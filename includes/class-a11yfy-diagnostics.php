<?php
/**
 * Support report: environment, background queue and recent failures. Built on
 * demand, shown to the administrator, and sent only when they press the button.
 * Contains no file names, file contents, email addresses or keys.
 *
 * @package a11yfy
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

class A11yfy_Diagnostics {

	/**
	 * @return array
	 */
	public static function report() {
		global $wpdb;

		$counts = array();
		foreach ( (array) $wpdb->get_results( $wpdb->prepare( 'SELECT status, COUNT(*) AS n FROM %i GROUP BY status', A11yfy_Jobs::table() ), ARRAY_A ) as $row ) { // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- custom plugin table.
			$counts[ $row['status'] ] = (int) $row['n'];
		}

		$failures = array();
		foreach ( A11yfy_Jobs::recent_failures( 20 ) as $row ) {
			// Codes only: a message may quote a file name or a path.
			$failures[] = array(
				'job_id'     => $row['job_id'],
				'status'     => $row['status'],
				'error_code' => $row['error_code'],
				'source'     => $row['source'],
				'attempts'   => (int) $row['poll_attempts'],
				'created_at' => $row['created_at'],
				'updated_at' => $row['updated_at'],
			);
		}

		return array(
			'plugin'   => array(
				'version' => A11YFY_VERSION,
				'engine'  => A11yfy_Admin::ENGINE_VERSION,
			),
			'site'     => array(
				'wordpress'          => get_bloginfo( 'version' ),
				'php'                => PHP_VERSION,
				'locale'             => get_locale(),
				'multisite'          => is_multisite(),
				'memory_limit'       => ini_get( 'memory_limit' ),
				'max_execution_time' => (int) ini_get( 'max_execution_time' ),
				'max_upload_bytes'   => (int) wp_max_upload_size(),
			),
			'settings' => array(
				'connected'     => A11yfy_Settings::is_connected(),
				'mode'          => A11yfy_Settings::get( 'mode' ),
				'save_strategy' => A11yfy_Settings::get( 'save_strategy' ),
				'webhook_mode'  => (bool) A11yfy_Settings::get( 'webhook_mode' ),
				'monthly_cap'   => (int) A11yfy_Settings::get( 'monthly_cap' ),
			),
			'queue'    => self::queue_state(),
			'jobs'     => $counts,
			'failures' => $failures,
		);
	}

	/**
	 * Is background work running at all? "overdue" actions with an old last run
	 * are the signature of a site whose WP-Cron never fires.
	 */
	private static function queue_state() {
		$state = array(
			'action_scheduler' => A11yfy_Queue::available(),
			'wp_cron_disabled' => defined( 'DISABLE_WP_CRON' ) && DISABLE_WP_CRON,
		);
		if ( ! A11yfy_Queue::available() || ! function_exists( 'as_get_scheduled_actions' ) ) {
			return $state;
		}
		$overdue          = as_get_scheduled_actions(
			array(
				'group'        => A11yfy_Queue::GROUP,
				'status'       => 'pending',
				'date'         => time() - 10 * MINUTE_IN_SECONDS,
				'date_compare' => '<=',
				'per_page'     => 100,
			),
			'ids'
		);
		$state['overdue'] = count( $overdue );

		$last              = as_get_scheduled_actions(
			array(
				'group'    => A11yfy_Queue::GROUP,
				'status'   => 'complete',
				'orderby'  => 'date',
				'order'    => 'DESC',
				'per_page' => 1,
			)
		);
		$last              = reset( $last );
		$date              = $last && $last->get_schedule() ? $last->get_schedule()->get_date() : null;
		$state['last_run'] = $date ? $date->format( 'Y-m-d H:i:s' ) : null;
		return $state;
	}

	/**
	 * @return string|WP_Error Reference number to quote to support.
	 */
	public static function send() {
		$client = new A11yfy_ApiClient();
		$result = $client->send_diagnostics( self::report() );
		if ( is_wp_error( $result ) ) {
			return $result;
		}
		if ( empty( $result['reference'] ) ) {
			return new WP_Error( 'a11yfy_bad_response', __( 'Something went wrong — please try again.', 'a11yfy-pdf-accessibility-checker-fixer' ) );
		}
		return (string) $result['reference'];
	}
}
