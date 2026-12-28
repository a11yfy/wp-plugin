<?php
/**
 * Regression tests for the 2026-12-19 audit fixes: monthly-cap reservation,
 * owner-password encryption, conservative name collisions, sub-directory URL
 * resolution, proxy-aware client IP, transient retries, GDPR email casing,
 * render-time URL handling and the stuck-queued sweep.
 *
 * @package a11yfy
 */

class Test_A11yfy_Audit_2026_12 extends WP_UnitTestCase {

	public function tear_down() {
		remove_all_filters( 'upload_dir' );
		remove_all_filters( 'a11yfy_client_ip' );
		unset( $_SERVER['HTTP_CF_CONNECTING_IP'], $_SERVER['HTTP_X_FORWARDED_FOR'] );
		$_SERVER['REMOTE_ADDR'] = '127.0.0.1';
		A11yfy_Settings::update( array( 'monthly_cap' => 0 ) );
		parent::tear_down();
	}

	private function make_pdf( $name, $contents = "%PDF-1.7\nbody\n%%EOF", $risk = 'high' ) {
		$uploads = wp_get_upload_dir();
		wp_mkdir_p( $uploads['basedir'] );
		$file = trailingslashit( $uploads['basedir'] ) . $name;
		file_put_contents( $file, $contents ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		$id = self::factory()->attachment->create_object(
			$name,
			0,
			array(
				'post_mime_type' => 'application/pdf',
				'guid'           => trailingslashit( $uploads['baseurl'] ) . $name,
			)
		);
		update_attached_file( $id, $file );
		update_post_meta( $id, '_a11yfy_risk', $risk );
		// Known page count → deterministic estimate (3 cr/page fallback).
		update_post_meta( $id, '_a11yfy_scan', array( 'pages' => 2 ) );
		return $id;
	}

	// ── Monthly cap: in-flight reservations count ──────────────────────────

	public function test_cap_counts_reserved_credits_of_in_flight_jobs() {
		$id       = $this->make_pdf( 'cap-a.pdf' );
		$estimate = A11yfy_Guardrails::estimate( array( $id ) );
		$this->assertGreaterThan( 0, $estimate['max'] );

		A11yfy_Settings::update( array( 'monthly_cap' => $estimate['max'] * 2 ) );
		$this->assertTrue( A11yfy_Guardrails::check( $id, 'bulk' ) );

		// Another file's job is in flight and holds most of the headroom.
		$other = $this->make_pdf( 'cap-b.pdf' );
		A11yfy_Jobs::create( $other, str_repeat( 'b', 64 ), 'cap-b.pdf', 'k-cap-b', 'bulk', $estimate['max'] + 1 );
		$this->assertSame( $estimate['max'] + 1, A11yfy_Jobs::reserved_total() );

		$result = A11yfy_Guardrails::check( $id, 'bulk' );
		$this->assertWPError( $result );
		$this->assertSame( 'a11yfy_monthly_cap', $result->get_error_code() );
	}

	public function test_finished_jobs_release_their_reservation() {
		$id     = $this->make_pdf( 'cap-c.pdf' );
		$row_id = A11yfy_Jobs::create( $id, str_repeat( 'c', 64 ), 'cap-c.pdf', 'k-cap-c', 'bulk', 40 );
		$this->assertSame( 40, A11yfy_Jobs::reserved_total() );
		A11yfy_Jobs::update( $row_id, array( 'status' => 'done' ) );
		$this->assertSame( 0, A11yfy_Jobs::reserved_total() );
	}

	// ── Encryption: owner-only passwords no longer block ───────────────────

	public function test_owner_password_pdf_is_not_blocked_by_the_byte_heuristic() {
		$id = $this->make_pdf( 'owner-only.pdf', "%PDF-1.7\nbody\ntrailer\n<< /Encrypt 9 0 R >>\n%%EOF" );
		$this->assertTrue( A11yfy_Guardrails::check( $id, 'manual' ) );
	}

	public function test_user_password_blocker_from_client_scan_blocks() {
		$id = $this->make_pdf( 'user-pw.pdf' );
		update_post_meta( $id, '_a11yfy_scan', array( 'origin' => 'client' ) );
		update_post_meta( $id, A11yfy_Guardrails::BLOCKED_META, 'encrypted' );
		$result = A11yfy_Guardrails::check( $id, 'manual' );
		$this->assertWPError( $result );
		$this->assertSame( 'a11yfy_encrypted', $result->get_error_code() );
	}

	// ── Conservative mode: never overwrite a foreign file ──────────────────

	public function test_conservative_mode_never_overwrites_an_existing_sibling() {
		$id      = $this->make_pdf( 'report.pdf' );
		$uploads = wp_get_upload_dir();
		$foreign = trailingslashit( $uploads['basedir'] ) . 'report-accessible.pdf';
		file_put_contents( $foreign, 'OWNER FILE' ); // phpcs:ignore WordPress.WP.AlternativeFunctions

		$tmp = wp_tempnam( 'remediated.pdf' );
		file_put_contents( $tmp, "%PDF-1.7\nremediated\n%%EOF" ); // phpcs:ignore WordPress.WP.AlternativeFunctions

		$method = new ReflectionMethod( 'A11yfy_Replacer', 'apply_conservative' );
		$method->setAccessible( true );
		$fields = $method->invoke( null, $id, get_attached_file( $id ), $tmp );

		$this->assertIsArray( $fields );
		$this->assertNotSame( $foreign, $fields['remediated_path'] );
		$this->assertSame( 'OWNER FILE', file_get_contents( $foreign ) ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		$this->assertFileExists( $fields['remediated_path'] );
	}

	// ── Visitor: sub-directory home + uploads-only lookups ─────────────────

	public function test_resolve_url_with_subdirectory_home() {
		$id      = $this->make_pdf( 'subdir-doc.pdf' );
		$uploads = wp_get_upload_dir();
		$host    = wp_parse_url( home_url(), PHP_URL_HOST );
		update_option( 'home', 'http://' . $host . '/blog' );

		$url = trailingslashit( $uploads['baseurl'] ) . 'subdir-doc.pdf';
		$this->assertSame( $id, A11yfy_Visitor::resolve_url( $url ) );
	}

	public function test_resolve_url_outside_uploads_writes_no_transient() {
		global $wpdb;
		$before = (int) $wpdb->get_var( "SELECT COUNT(*) FROM {$wpdb->options} WHERE option_name LIKE '\\_transient\\_a11yfy\\_url2id\\_%'" );
		$this->assertSame( 0, A11yfy_Visitor::resolve_url( home_url( '/random-' . wp_generate_password( 8, false ) . '.pdf' ) ) );
		$uploads = wp_get_upload_dir();
		$this->assertSame( 0, A11yfy_Visitor::resolve_url( trailingslashit( $uploads['baseurl'] ) . 'missing-' . wp_generate_password( 8, false ) . '.pdf' ) );
		$after = (int) $wpdb->get_var( "SELECT COUNT(*) FROM {$wpdb->options} WHERE option_name LIKE '\\_transient\\_a11yfy\\_url2id\\_%'" );
		$this->assertSame( $before, $after );
	}

	// ── Visitor: client IP behind proxies ──────────────────────────────────

	public function test_cf_connecting_ip_trusted_only_from_cloudflare() {
		$_SERVER['HTTP_CF_CONNECTING_IP'] = '203.0.113.7';

		$_SERVER['REMOTE_ADDR'] = '198.51.100.9'; // Not Cloudflare: header ignored.
		$this->assertSame( '198.51.100.9', A11yfy_Visitor::client_ip() );

		$_SERVER['REMOTE_ADDR'] = '172.64.1.1';   // Cloudflare edge.
		$this->assertSame( '203.0.113.7', A11yfy_Visitor::client_ip() );
	}

	public function test_ipv6_clients_share_their_64_bucket() {
		$_SERVER['REMOTE_ADDR'] = '2001:db8:1:2::1';
		$a                      = A11yfy_Visitor::ip_hash();
		$_SERVER['REMOTE_ADDR'] = '2001:db8:1:2:ffff::9';
		$b                      = A11yfy_Visitor::ip_hash();
		$_SERVER['REMOTE_ADDR'] = '2001:db8:1:3::1';
		$c                      = A11yfy_Visitor::ip_hash();
		$this->assertSame( $a, $b );
		$this->assertNotSame( $a, $c );
	}

	public function test_ip_in_ranges() {
		$this->assertTrue( A11yfy_Visitor::ip_in_ranges( '10.1.2.3', array( '10.0.0.0/8' ) ) );
		$this->assertFalse( A11yfy_Visitor::ip_in_ranges( '11.1.2.3', array( '10.0.0.0/8' ) ) );
		$this->assertTrue( A11yfy_Visitor::ip_in_ranges( '192.168.1.5', array( '192.168.1.5' ) ) );
		$this->assertTrue( A11yfy_Visitor::ip_in_ranges( '2606:4700::1', array( '2606:4700::/32' ) ) );
		$this->assertFalse( A11yfy_Visitor::ip_in_ranges( 'not-an-ip', array( '0.0.0.0/0' ) ) );
	}

	// ── API client: transient errors without an API body retry ─────────────

	public function test_retry_class_for_bare_http_errors() {
		$this->assertSame( 'retry', A11yfy_ApiClient::retry_class( 'a11yfy_http_502' ) );
		$this->assertSame( 'retry', A11yfy_ApiClient::retry_class( 'a11yfy_http_429' ) );
		$this->assertSame( 'fatal', A11yfy_ApiClient::retry_class( 'a11yfy_http_400' ) );
		$this->assertSame( 'fatal', A11yfy_ApiClient::retry_class( 'content_loss' ) );
		$this->assertSame( 'retry', A11yfy_ApiClient::retry_class( 'service_unavailable' ) );
	}

	// ── GDPR: email matching is case-insensitive ───────────────────────────

	public function test_requests_email_is_lowercased_and_erased_case_insensitively() {
		$id = $this->make_pdf( 'gdpr.pdf' );
		A11yfy_Requests::add( $id, 'Visitor@Example.COM', str_repeat( 'a', 64 ), 'en_US' );
		$this->assertCount( 1, A11yfy_Requests::rows_for_email( 'visitor@example.com' ) );
		$this->assertSame( 1, A11yfy_Requests::erase_email( 'VISITOR@example.com' ) );
		$this->assertCount( 0, A11yfy_Requests::rows_for_email( 'visitor@example.com' ) );
	}

	public function test_purge_drops_ancient_queued_requests() {
		global $wpdb;
		$id = $this->make_pdf( 'ancient.pdf' );
		A11yfy_Requests::add( $id, 'old@example.com', str_repeat( 'a', 64 ), 'en_US' );
		$wpdb->query( // phpcs:ignore WordPress.DB.DirectDatabaseQuery
			$wpdb->prepare(
				'UPDATE %i SET created_at = %s, updated_at = %s',
				A11yfy_Requests::table(),
				gmdate( 'Y-m-d H:i:s', time() - 90 * DAY_IN_SECONDS ),
				gmdate( 'Y-m-d H:i:s', time() - 90 * DAY_IN_SECONDS )
			)
		);
		A11yfy_Requests::purge();
		$this->assertCount( 0, A11yfy_Requests::rows_for_email( 'old@example.com' ) );
	}

	// ── Jobs: stale queued rows are found for the reconcile sweep ──────────

	public function test_stale_queued_rows() {
		global $wpdb;
		$id     = $this->make_pdf( 'stale.pdf' );
		$row_id = A11yfy_Jobs::create( $id, str_repeat( 'd', 64 ), 'stale.pdf', 'k-stale', 'auto', 6 );
		$this->assertCount( 0, A11yfy_Jobs::stale_queued_rows( 15 ) );
		$wpdb->update( A11yfy_Jobs::table(), array( 'updated_at' => gmdate( 'Y-m-d H:i:s', time() - HOUR_IN_SECONDS ) ), array( 'id' => $row_id ) ); // phpcs:ignore WordPress.DB.DirectDatabaseQuery
		$rows = A11yfy_Jobs::stale_queued_rows( 15 );
		$this->assertCount( 1, $rows );
		$this->assertSame( $row_id, (int) $rows[0]['id'] );
	}

	// ── Render-time URLs ───────────────────────────────────────────────────

	public function test_content_filter_swaps_conservative_and_busts_inplace() {
		$uploads = wp_get_upload_dir();
		$cons    = $this->make_pdf( 'cons.pdf' );
		$inpl    = $this->make_pdf( 'inpl.pdf' );
		$plain   = $this->make_pdf( 'plain.pdf' );
		$sibling = trailingslashit( $uploads['basedir'] ) . 'cons-accessible.pdf';
		file_put_contents( $sibling, '%PDF-1.7' ); // phpcs:ignore WordPress.WP.AlternativeFunctions

		A11yfy_Map::upsert(
			$cons,
			array(
				'mode'            => 'conservative',
				'remediated_path' => $sibling,
				'remediated_hash' => str_repeat( 'e', 64 ),
				'original_hash'   => str_repeat( 'f', 64 ),
				'status'          => 'active',
			)
		);
		A11yfy_Map::upsert(
			$inpl,
			array(
				'mode'            => 'inplace',
				'remediated_path' => get_attached_file( $inpl ),
				'remediated_hash' => '0123456789abcdef' . str_repeat( '0', 48 ),
				'original_hash'   => str_repeat( '1', 64 ),
				'status'          => 'active',
			)
		);

		$base    = trailingslashit( $uploads['baseurl'] );
		$content = '<a href="' . $base . 'cons.pdf">A</a> <a href="' . $base . 'inpl.pdf">B</a> <a href="' . $base . 'plain.pdf">C</a>';
		$out     = A11yfy_Replacer::filter_content( $content );

		$this->assertStringContainsString( $base . 'cons-accessible.pdf', $out );
		$this->assertStringContainsString( $base . 'inpl.pdf?a11yfy=0123456789', $out );
		$this->assertStringContainsString( 'href="' . $base . 'plain.pdf"', $out );
		$this->assertNotEmpty( $plain );
	}

	public function test_attachment_url_filter_ignores_non_pdf() {
		$this->assertSame( 'https://example.org/img.jpg', A11yfy_Replacer::filter_attachment_url( 'https://example.org/img.jpg', 123 ) );
	}

	// ── Visual e2e round (2026-12-19): restore, noop, queue, stats ─────────

	public function test_restore_brings_back_the_pre_remediation_verdict() {
		$id     = $this->make_pdf( 'restore-verdict.pdf', '%PDF-1.7 remediated' );
		$backup = wp_tempnam( 'a11yfy-orig' );
		file_put_contents( $backup, '%PDF-1.7 original' ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		A11yfy_Map::upsert(
			$id,
			array(
				'mode'            => 'inplace',
				'remediated_path' => get_attached_file( $id ),
				'backup_path'     => $backup,
				'remediated_hash' => str_repeat( 'a', 64 ),
				'original_hash'   => str_repeat( 'b', 64 ),
				'status'          => 'active',
			)
		);
		// Post-remediation rescan said "fine"; the snapshot says "critical".
		update_post_meta( $id, '_a11yfy_risk', 'compliant' );
		update_post_meta( $id, '_a11yfy_scan', array( 'origin' => 'client', 'risk' => 'low', 'compliant' => true ) );
		update_post_meta(
			$id,
			'_a11yfy_scan_before',
			array(
				'origin'         => 'client',
				'risk'           => 'critical',
				'compliant'      => false,
				'engine_version' => '0.9.0',
				'scanned_at'     => 1700000000,
			)
		);

		$this->assertTrue( A11yfy_Replacer::restore( $id ) );
		$this->assertSame( 'critical', get_post_meta( $id, '_a11yfy_risk', true ) );
		$this->assertFalse( A11yfy_Guardrails::is_marked_compliant( $id ) );
		$this->assertSame( '0.9.0', get_post_meta( $id, '_a11yfy_scan_engine', true ) );
		$this->assertSame( '', get_post_meta( $id, '_a11yfy_scan_before', true ) );
	}

	public function test_restore_without_snapshot_leaves_the_file_unscanned() {
		$id     = $this->make_pdf( 'restore-nosnap.pdf', '%PDF-1.7 remediated', 'compliant' );
		$backup = wp_tempnam( 'a11yfy-orig' );
		file_put_contents( $backup, '%PDF-1.7 original' ); // phpcs:ignore WordPress.WP.AlternativeFunctions
		A11yfy_Map::upsert(
			$id,
			array(
				'mode'            => 'inplace',
				'remediated_path' => get_attached_file( $id ),
				'backup_path'     => $backup,
				'remediated_hash' => str_repeat( 'a', 64 ),
				'original_hash'   => str_repeat( 'b', 64 ),
				'status'          => 'active',
			)
		);
		$this->assertTrue( A11yfy_Replacer::restore( $id ) );
		$this->assertSame( '', get_post_meta( $id, '_a11yfy_risk', true ) );
	}

	public function test_noop_for_current_bytes_hides_fix_and_fix_all() {
		$id = $this->make_pdf( 'noop.pdf', '%PDF-1.7 noop', 'critical' );
		update_post_meta( $id, '_a11yfy_scan', array( 'pages' => 2, 'file_hash' => str_repeat( 'c', 64 ) ) );
		$row = A11yfy_Jobs::create( $id, str_repeat( 'c', 64 ), 'noop.pdf', 'k-noop', 'manual' );
		A11yfy_Jobs::update( $row, array( 'status' => 'done', 'treatment' => 'noop' ) );

		$this->assertNotNull( A11yfy_Jobs::current_noop( $id ) );
		$this->assertNotContains( $id, A11yfy_Admin::non_compliant_ids() );
		$badge = A11yfy_Admin::badge_html( $id );
		$this->assertStringContainsString( 'No errors found', $badge );
		$this->assertStringNotContainsString( 'manual review', $badge );
		$this->assertSame( '', A11yfy_Admin::fixable_estimate_label( $id ) );

		// New bytes (re-upload): the old noop no longer applies.
		update_post_meta( $id, '_a11yfy_scan', array( 'pages' => 2, 'file_hash' => str_repeat( 'd', 64 ) ) );
		$this->assertNull( A11yfy_Jobs::current_noop( $id ) );
		$this->assertContains( $id, A11yfy_Admin::non_compliant_ids() );
	}

	public function test_pending_submit_is_shown_and_not_stacked() {
		$id = $this->make_pdf( 'pending.pdf' );
		$this->assertFalse( A11yfy_Queue::submit_pending( $id ) );
		A11yfy_Queue::enqueue_remediation( $id, 'manual' );
		A11yfy_Queue::enqueue_remediation( $id, 'manual' );
		$this->assertTrue( A11yfy_Queue::submit_pending( $id ) );
		$this->assertTrue( A11yfy_Queue::submit_pending( $id, 'manual' ) );
		$this->assertFalse( A11yfy_Queue::submit_pending( $id, 'visitor' ) );
		$this->assertStringContainsString( 'in progress', A11yfy_Admin::badge_html( $id ) );
		if ( function_exists( 'as_get_scheduled_actions' ) ) {
			$this->assertCount(
				1,
				as_get_scheduled_actions(
					array(
						'hook'   => 'a11yfy_submit_job',
						'args'   => array( $id, 'manual' ),
						'status' => ActionScheduler_Store::STATUS_PENDING,
					),
					'ids'
				)
			);
		}
	}

	public function test_stats_count_a_remediated_file_once() {
		$id = $this->make_pdf( 'stats-once.pdf', '%PDF-1.7', 'low' );
		A11yfy_Map::upsert(
			$id,
			array(
				'mode'            => 'inplace',
				'remediated_path' => get_attached_file( $id ),
				'remediated_hash' => str_repeat( 'a', 64 ),
				'original_hash'   => str_repeat( 'b', 64 ),
				'status'          => 'active',
			)
		);
		$stats = A11yfy_Admin::stats();
		$this->assertSame( 1, $stats['remediated'] );
		$this->assertSame( 0, $stats['low'] );
		$this->assertSame( $stats['total'], $stats['compliant'] + $stats['low'] + $stats['medium'] + $stats['high'] + $stats['critical'] + $stats['remediated'] + $stats['unscanned'] );
	}
}
