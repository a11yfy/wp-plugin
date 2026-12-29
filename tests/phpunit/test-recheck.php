<?php
/**
 * Late results: a job recorded as failed or stalled that finished afterwards,
 * the visible failure reason, and the diagnostics report.
 *
 * @package a11yfy
 */

class Test_A11yfy_Recheck extends WP_UnitTestCase {

	const JOB = '96b3993f-3f88-4dd0-b731-e10a106f5ec1';

	/** @var array Mocked answers by URL suffix. */
	private $api = array();

	/** @var array Bodies sent to /diagnostics. */
	private $sent = array();

	/** @var int */
	private $attachment;

	public function set_up() {
		parent::set_up();
		A11yfy_Settings::set_api_key( 'ak_test_0123456789abcdef' );
		A11yfy_Settings::update(
			array(
				'low_credit_threshold' => 0,
				'save_strategy'        => 'inplace',
			)
		);
		$file = wp_upload_dir()['path'] . '/secret-name-' . wp_generate_password( 6, false ) . '.pdf';
		file_put_contents( $file, "%PDF-1.4\noriginal" );
		$this->attachment = self::factory()->attachment->create_object( $file, 0, array( 'post_mime_type' => 'application/pdf' ) );
		$this->sent       = array();
		$this->api        = array( '/balance' => array( 'credits' => 5000 ) );
		add_filter( 'pre_http_request', array( $this, 'mock' ), 10, 3 );
	}

	public function tear_down() {
		remove_filter( 'pre_http_request', array( $this, 'mock' ), 10 );
		parent::tear_down();
	}

	public function mock( $preempt, $args, $url ) {
		$response = array(
			'headers'  => array(),
			'response' => array(
				'code'    => 200,
				'message' => 'OK',
			),
			'cookies'  => array(),
			'filename' => isset( $args['filename'] ) ? $args['filename'] : null,
		);
		if ( 'https://93.184.216.34/out.pdf' === $url ) {
			$response['body'] = "%PDF-1.7\nfixed";
			if ( ! empty( $args['filename'] ) ) {
				file_put_contents( $args['filename'], $response['body'] );
			}
			return $response;
		}
		if ( false !== strpos( $url, '/diagnostics' ) ) {
			$this->sent[]     = $args['body'];
			$response['body'] = wp_json_encode( array( 'reference' => 'AB12CD34' ) );
			return $response;
		}
		foreach ( $this->api as $suffix => $body ) {
			if ( substr( $url, -strlen( $suffix ) ) === $suffix ) {
				$response['body'] = wp_json_encode( $body );
				return $response;
			}
		}
		return new WP_Error( 'http_request_failed', 'unmocked ' . $url );
	}

	private function row( $status, $fields = array() ) {
		$hash = hash_file( 'sha256', get_attached_file( $this->attachment ) );
		$id   = A11yfy_Jobs::create( $this->attachment, $hash, 'secret-name.pdf', 'wp-' . $hash . '-' . $this->attachment, 'manual' );
		A11yfy_Jobs::update( $id, array_merge( array( 'status' => $status, 'job_id' => self::JOB, 'credits_used' => 0 ), $fields ) );
		return $id;
	}

	private function finished() {
		$this->api[ '/jobs/' . self::JOB ]             = array( 'status' => 'done' );
		$this->api[ '/jobs/' . self::JOB . '/result' ] = array(
			'status'       => 'done',
			'credits_used' => 229,
			'treatment'    => 'technical',
			'compliant'    => true,
			'output_url'   => 'https://93.184.216.34/out.pdf',
		);
	}

	public function test_recheck_saves_a_result_that_arrived_after_the_failure() {
		$id = $this->row( 'failed', array( 'error_code' => 'busy' ) );
		$this->finished();
		$spent = A11yfy_Guardrails::month_spend();

		$this->assertSame( 'done', A11yfy_RemediateService::recheck( $id ) );
		$row = A11yfy_Jobs::get( $id );
		$this->assertSame( 'done', $row['status'] );
		$this->assertNull( $row['error_code'] );
		$this->assertSame( "%PDF-1.7\nfixed", file_get_contents( get_attached_file( $this->attachment ) ) );
		$this->assertSame( $spent + 229, A11yfy_Guardrails::month_spend() );

		// Asking again changes nothing and spends nothing.
		$this->assertSame( 'done', A11yfy_RemediateService::recheck( $id ) );
		$this->assertSame( $spent + 229, A11yfy_Guardrails::month_spend() );
	}

	public function test_a_replaced_file_is_never_overwritten() {
		$id = $this->row( 'failed' );
		$this->finished();
		file_put_contents( get_attached_file( $this->attachment ), "%PDF-1.4\nnew edition" );

		$this->assertWPError( A11yfy_RemediateService::recheck( $id ) );
		$this->assertSame( "%PDF-1.4\nnew edition", file_get_contents( get_attached_file( $this->attachment ) ) );
		$this->assertSame( 'failed', A11yfy_Jobs::get( $id )['status'] );
	}

	public function test_still_failed_and_unreachable_keep_the_failure() {
		$id = $this->row( 'failed' );
		$this->assertWPError( A11yfy_RemediateService::recheck( $id ) );
		$this->api[ '/jobs/' . self::JOB ] = array(
			'status' => 'failed',
			'error'  => array(
				'code'    => 'content_loss',
				'message' => 'Processing was stopped.',
			),
		);
		$this->assertSame( 'failed', A11yfy_RemediateService::recheck( $id ) );
		$this->assertStringContainsString( 'Processing was stopped.', A11yfy_Admin::badge_html( $this->attachment ) );
	}

	public function test_a_running_job_goes_back_in_flight() {
		$id                                = $this->row( 'stalled' );
		$this->api[ '/jobs/' . self::JOB ] = array( 'status' => 'processing' );
		$this->assertSame( 'processing', A11yfy_RemediateService::recheck( $id ) );
		$this->assertSame( 'submitted', A11yfy_Jobs::get( $id )['status'] );
	}

	public function test_hourly_check_schedules_only_the_repaired_job() {
		$id = $this->row( 'failed' );
		A11yfy_Queue::credit_check();
		$this->assertFalse( as_has_scheduled_action( 'a11yfy_recheck_job', array( $id ), A11yfy_Queue::GROUP ) );

		$this->api['/balance']['job_updates'] = array(
			array(
				'job_id' => self::JOB,
				'status' => 'done',
			),
		);
		A11yfy_Queue::credit_check();
		A11yfy_Queue::credit_check();
		$actions = as_get_scheduled_actions(
			array(
				'hook'   => 'a11yfy_recheck_job',
				'args'   => array( $id ),
				'status' => 'pending',
			),
			'ids'
		);
		$this->assertCount( 1, $actions );

		// The scheduled action itself brings the file home.
		$this->finished();
		do_action( 'a11yfy_recheck_job', $id );
		$this->assertSame( 'done', A11yfy_Jobs::get( $id )['status'] );
	}

	public function test_finalize_stores_the_reason() {
		$id = $this->row( 'processing', array( 'credits_used' => null ) );
		$this->api[ '/jobs/' . self::JOB . '/result' ] = array(
			'status' => 'failed',
			'error'  => array(
				'code'    => 'busy',
				'message' => 'The service was overloaded.',
			),
		);
		A11yfy_RemediateService::finalize( $id );
		$row = A11yfy_Jobs::get( $id );
		$this->assertSame( 'busy', $row['error_code'] );
		$this->assertStringContainsString( 'temporary problem', A11yfy_Jobs::failure_message( $row ) );
		$this->assertStringContainsString( self::JOB, A11yfy_Jobs::support_note( $row ) );
	}

	public function test_diagnostics_hold_codes_but_no_names_or_keys() {
		$this->row( 'failed', array( 'error_code' => 'busy', 'error_message' => 'secret-name.pdf broke' ) );
		$this->assertSame( 'AB12CD34', A11yfy_Diagnostics::send() );
		$body = $this->sent[0];
		$this->assertStringContainsString( self::JOB, $body );
		$this->assertStringContainsString( '"overdue"', $body );
		foreach ( array( 'secret-name', 'ak_test_', get_option( 'admin_email' ) ) as $private ) {
			$this->assertStringNotContainsString( $private, $body );
		}
	}
}
