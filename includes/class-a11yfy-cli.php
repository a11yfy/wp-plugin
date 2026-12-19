<?php
/**
 * WP-CLI commands: `wp a11yfy <command>`.
 *
 * Operator tooling for agencies and hosts: inspect state, queue fixes in bulk
 * from cron/CI, restore, and run the maintenance sweeps on demand. Every
 * command goes through the same guardrails as the admin UI (monthly cap,
 * blockers, hash-gate) — the CLI never bypasses a money or safety check.
 *
 * @package a11yfy
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

/**
 * Manage PDF accessibility remediation with a11yfy.
 */
class A11yfy_CLI {

	/**
	 * Show connection, credits, monthly spend and PDF counters.
	 *
	 * ## OPTIONS
	 *
	 * [--format=<format>]
	 * : Output format.
	 * ---
	 * default: yaml
	 * options:
	 *   - yaml
	 *   - json
	 * ---
	 *
	 * ## EXAMPLES
	 *
	 *     wp a11yfy status
	 *
	 * @param array $args       Positional args.
	 * @param array $assoc_args Flags.
	 */
	public function status( $args, $assoc_args ) {
		self::load_admin();
		$stats   = A11yfy_Admin::stats();
		$balance = A11yfy_Settings::is_connected() ? A11yfy_Queue::balance( true ) : null;
		$cap     = (int) A11yfy_Settings::get( 'monthly_cap' );
		$data    = array(
			'connected'        => A11yfy_Settings::is_connected(),
			'mode'             => (string) A11yfy_Settings::get( 'mode' ),
			'credits'          => is_array( $balance ) && isset( $balance['credits'] ) ? (int) $balance['credits'] : null,
			'monthly_cap'      => $cap > 0 ? $cap : null,
			'month_spend'      => A11yfy_Guardrails::month_spend(),
			'reserved_credits' => A11yfy_Jobs::reserved_total(),
			'pdfs'             => $stats,
		);
		WP_CLI::print_value( $data, array( 'format' => \WP_CLI\Utils\get_flag_value( $assoc_args, 'format', 'yaml' ) ) );
	}

	/**
	 * Queue remediation for PDFs.
	 *
	 * ## OPTIONS
	 *
	 * [<id>...]
	 * : Attachment IDs. Omit and pass --all-failing to queue every PDF the
	 * scan marked as not accessible (same set as the dashboard's "Fix all").
	 *
	 * [--all-failing]
	 * : Queue every non-compliant PDF.
	 *
	 * [--dry-run]
	 * : Only show what would be queued and the credit estimate.
	 *
	 * ## EXAMPLES
	 *
	 *     wp a11yfy fix 123 456
	 *     wp a11yfy fix --all-failing --dry-run
	 *
	 * @param array $args       Attachment IDs.
	 * @param array $assoc_args Flags.
	 */
	public function fix( $args, $assoc_args ) {
		self::require_connected();
		self::load_admin();
		$ids = array_map( 'intval', $args );
		if ( \WP_CLI\Utils\get_flag_value( $assoc_args, 'all-failing', false ) ) {
			$ids = array_merge( $ids, array_map( 'intval', A11yfy_Admin::non_compliant_ids() ) );
		}
		$ids = array_values( array_unique( array_filter( $ids ) ) );
		if ( ! $ids ) {
			WP_CLI::error( 'No attachment IDs given (pass IDs or --all-failing).' );
		}
		$estimate = A11yfy_Guardrails::estimate( $ids );
		WP_CLI::log( sprintf( '%d PDF(s), estimated %d–%d credits.', count( $ids ), $estimate['min'], $estimate['max'] ) );
		if ( \WP_CLI\Utils\get_flag_value( $assoc_args, 'dry-run', false ) ) {
			return;
		}
		$queued = 0;
		foreach ( $ids as $id ) {
			if ( 'application/pdf' !== get_post_mime_type( $id ) ) {
				WP_CLI::warning( sprintf( '#%d is not a PDF attachment — skipped.', $id ) );
				continue;
			}
			// Same pre-check as the UI; the queued submit re-checks under lock.
			$check = A11yfy_Guardrails::check( $id, 'manual' );
			if ( is_wp_error( $check ) && 'a11yfy_reapply' !== $check->get_error_code() ) {
				WP_CLI::warning( sprintf( '#%d: %s', $id, $check->get_error_message() ) );
				continue;
			}
			A11yfy_Queue::enqueue_remediation( $id, 'manual' );
			++$queued;
		}
		WP_CLI::success( sprintf( '%d PDF(s) queued.', $queued ) );
	}

	/**
	 * Restore the original of a remediated PDF.
	 *
	 * ## OPTIONS
	 *
	 * <id>...
	 * : Attachment IDs.
	 *
	 * @param array $args Attachment IDs.
	 */
	public function restore( $args ) {
		foreach ( array_map( 'intval', $args ) as $id ) {
			$result = A11yfy_Replacer::restore( $id );
			if ( is_wp_error( $result ) ) {
				WP_CLI::warning( sprintf( '#%d: %s', $id, $result->get_error_message() ) );
			} else {
				WP_CLI::log( sprintf( '#%d restored.', $id ) );
			}
		}
	}

	/**
	 * List remediation jobs.
	 *
	 * ## OPTIONS
	 *
	 * [--status=<status>]
	 * : Only jobs in this status (queued, submitted, processing, finalizing, done, failed, stalled).
	 *
	 * [--limit=<n>]
	 * : Maximum rows.
	 * ---
	 * default: 50
	 * ---
	 *
	 * [--format=<format>]
	 * : Output format (table, csv, json, yaml).
	 * ---
	 * default: table
	 * ---
	 *
	 * @param array $args       Unused.
	 * @param array $assoc_args Flags.
	 */
	public function jobs( $args, $assoc_args ) {
		global $wpdb;
		$limit  = max( 1, (int) \WP_CLI\Utils\get_flag_value( $assoc_args, 'limit', 50 ) );
		$status = (string) \WP_CLI\Utils\get_flag_value( $assoc_args, 'status', '' );
		// Two literal queries (no concatenated SQL) — statically verifiable.
		if ( '' !== $status ) {
			$rows = $wpdb->get_results( // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- custom plugin table, CLI only.
				$wpdb->prepare(
					'SELECT id, attachment_id, status, source, credits_used, reserved_credits, error_code, updated_at FROM %i WHERE status = %s ORDER BY id DESC LIMIT %d',
					A11yfy_Jobs::table(),
					$status,
					$limit
				),
				ARRAY_A
			);
		} else {
			$rows = $wpdb->get_results( // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- custom plugin table, CLI only.
				$wpdb->prepare(
					'SELECT id, attachment_id, status, source, credits_used, reserved_credits, error_code, updated_at FROM %i ORDER BY id DESC LIMIT %d',
					A11yfy_Jobs::table(),
					$limit
				),
				ARRAY_A
			);
		}
		\WP_CLI\Utils\format_items(
			\WP_CLI\Utils\get_flag_value( $assoc_args, 'format', 'table' ),
			$rows,
			array( 'id', 'attachment_id', 'status', 'source', 'credits_used', 'reserved_credits', 'error_code', 'updated_at' )
		);
	}

	/**
	 * Run the maintenance sweeps now (job reconcile, request purge,
	 * subscriber notify retry, rate-limit counter cleanup).
	 */
	public function maintenance() {
		A11yfy_Queue::reconcile();
		A11yfy_Requests::purge();
		WP_CLI::success( 'Maintenance sweeps ran.' );
	}

	private static function require_connected() {
		if ( ! A11yfy_Settings::is_connected() ) {
			WP_CLI::error( 'This site is not connected to a11yfy (Settings → API key).' );
		}
	}

	private static function load_admin() {
		if ( ! class_exists( 'A11yfy_Admin' ) ) {
			require_once A11YFY_PLUGIN_DIR . 'includes/admin/class-a11yfy-admin.php';
		}
	}
}
