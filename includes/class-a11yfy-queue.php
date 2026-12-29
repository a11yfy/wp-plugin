<?php
/**
 * Background queue glue — everything runs on Action Scheduler (§13.2):
 * one central queue, rate-limit friendly, retry with visibility.
 * Falls back to WP-cron single events when AS is unavailable.
 *
 * @package a11yfy
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

class A11yfy_Queue {

	const GROUP = 'a11yfy';

	public static function init() {
		A11yfy_Replacer::init();

		// AS action callbacks.
		add_action( 'a11yfy_submit_job', array( 'A11yfy_RemediateService', 'submit' ), 10, 2 );
		add_action( 'a11yfy_retry_submit', array( 'A11yfy_RemediateService', 'do_submit' ) );
		add_action( 'a11yfy_poll_job', array( 'A11yfy_RemediateService', 'poll' ) );
		add_action( 'a11yfy_recheck_job', array( 'A11yfy_RemediateService', 'recheck' ) );
		add_action( 'a11yfy_triage', array( 'A11yfy_Triage', 'run' ) );
		add_action( 'a11yfy_reconcile', array( __CLASS__, 'reconcile' ) );
		add_action( 'a11yfy_credit_check', array( __CLASS__, 'credit_check' ) );
		add_action( 'a11yfy_purge_requests', array( 'A11yfy_Requests', 'purge' ) );

		// Recurring maintenance (idempotent scheduling).
		add_action( 'init', array( __CLASS__, 'schedule_recurring' ) );
	}

	public static function available() {
		return function_exists( 'as_enqueue_async_action' );
	}

	public static function schedule_recurring() {
		if ( ! self::available() ) {
			return;
		}
		// Daily visitor-request maintenance (GDPR retention + notify retry) —
		// runs regardless of connection: stored emails must age out even on a
		// disconnected site.
		if ( ! as_next_scheduled_action( 'a11yfy_purge_requests', array(), self::GROUP ) ) {
			as_schedule_recurring_action( time() + 900, DAY_IN_SECONDS, 'a11yfy_purge_requests', array(), self::GROUP );
		}
		if ( ! A11yfy_Settings::is_connected() ) {
			return;
		}
		// Reconciliation sweep — mandatory even in future webhook mode (at-most-once!).
		if ( ! as_next_scheduled_action( 'a11yfy_reconcile', array(), self::GROUP ) ) {
			as_schedule_recurring_action( time() + 300, 15 * MINUTE_IN_SECONDS, 'a11yfy_reconcile', array(), self::GROUP );
		}
		// Hourly low-credit poll (§14/15) — doubles as the pending-request resume tick.
		if ( ! as_next_scheduled_action( 'a11yfy_credit_check', array(), self::GROUP ) ) {
			as_schedule_recurring_action( time() + 600, HOUR_IN_SECONDS, 'a11yfy_credit_check', array(), self::GROUP );
		}
	}

	// ── Enqueue helpers ────────────────────────────────────────────────────

	/** Sources a submit action can carry (args = [ attachment_id, source ]). */
	const SUBMIT_SOURCES = array( 'manual', 'bulk', 'visitor', 'auto' );

	/**
	 * Is a submit for this attachment already waiting in the queue? The job
	 * row only exists once the async submit runs, so without this the list
	 * keeps offering "Fix" (and accepts a second click) until the queue
	 * runner picks the action up.
	 *
	 * @param int         $attachment_id Attachment.
	 * @param string|null $source        Only this source; null = any.
	 * @return bool
	 */
	public static function submit_pending( $attachment_id, $source = null ) {
		$sources = null === $source ? self::SUBMIT_SOURCES : array( $source );
		foreach ( $sources as $src ) {
			$args = array( (int) $attachment_id, $src );
			if ( self::available() && function_exists( 'as_has_scheduled_action' ) ) {
				if ( as_has_scheduled_action( 'a11yfy_submit_job', $args, self::GROUP ) ) {
					return true;
				}
			} elseif ( false !== wp_next_scheduled( 'a11yfy_submit_job', $args ) ) {
				return true;
			}
		}
		return false;
	}

	public static function enqueue_remediation( $attachment_id, $source ) {
		// Same attachment + source already queued: a double click or a
		// repeated "Fix all" must not stack identical submits.
		if ( self::submit_pending( $attachment_id, $source ) ) {
			return;
		}
		if ( self::available() ) {
			as_enqueue_async_action( 'a11yfy_submit_job', array( (int) $attachment_id, $source ), self::GROUP );
		} else {
			wp_schedule_single_event( time() + 5, 'a11yfy_submit_job', array( (int) $attachment_id, $source ) );
		}
	}

	public static function enqueue_triage( $attachment_id ) {
		if ( self::available() ) {
			as_enqueue_async_action( 'a11yfy_triage', array( (int) $attachment_id ), self::GROUP );
		} else {
			wp_schedule_single_event( time() + 5, 'a11yfy_triage', array( (int) $attachment_id ) );
		}
	}

	public static function schedule_poll( $row_id, $delay_seconds ) {
		if ( self::available() ) {
			as_schedule_single_action( time() + $delay_seconds, 'a11yfy_poll_job', array( (int) $row_id ), self::GROUP );
		} else {
			wp_schedule_single_event( time() + $delay_seconds, 'a11yfy_poll_job', array( (int) $row_id ) );
		}
	}

	public static function schedule_recheck( $row_id, $delay_seconds ) {
		if ( self::available() ) {
			as_schedule_single_action( time() + $delay_seconds, 'a11yfy_recheck_job', array( (int) $row_id ), self::GROUP );
		} else {
			wp_schedule_single_event( time() + $delay_seconds, 'a11yfy_recheck_job', array( (int) $row_id ) );
		}
	}

	/**
	 * Fetch files that were finished after this site recorded them as failed:
	 * the balance answer lists the jobs a11yfy support repaired, and a stalled
	 * job may simply have finished late (a long queue at the service). A failed
	 * row is tried at most once a day, so a file that cannot be saved does not
	 * loop; a stalled one is asked about on every hourly run.
	 *
	 * @param array $balance Fresh /v1/balance payload.
	 * @param array $rows    A11yfy_Jobs::recoverable_rows().
	 */
	private static function pick_up_late_results( array $balance, array $rows ) {
		$finished = array();
		foreach ( isset( $balance['job_updates'] ) ? (array) $balance['job_updates'] : array() as $update ) {
			if ( isset( $update['job_id'], $update['status'] ) && 'done' === $update['status'] ) {
				$finished[] = (string) $update['job_id'];
			}
		}
		foreach ( $rows as $row ) {
			if ( 'stalled' !== $row['status'] && ! in_array( $row['job_id'], $finished, true ) ) {
				continue;
			}
			$key = 'a11yfy_recheck_' . (int) $row['id'];
			if ( get_transient( $key ) ) {
				continue;
			}
			set_transient( $key, 1, 'stalled' === $row['status'] ? 50 * MINUTE_IN_SECONDS : DAY_IN_SECONDS );
			self::schedule_recheck( (int) $row['id'], wp_rand( 5, 60 ) );
		}
	}

	public static function schedule_submit_retry( $row_id, $delay_seconds ) {
		if ( self::available() ) {
			as_schedule_single_action( time() + $delay_seconds, 'a11yfy_retry_submit', array( (int) $row_id ), self::GROUP );
		} else {
			wp_schedule_single_event( time() + $delay_seconds, 'a11yfy_retry_submit', array( (int) $row_id ) );
		}
	}

	// ── Recurring jobs ─────────────────────────────────────────────────────

	/**
	 * Reconciliation: any in-flight job with no poll activity for 10+ minutes
	 * gets a fresh poll (covers lost single actions, crashed workers, etc.).
	 */
	public static function reconcile() {
		foreach ( A11yfy_Jobs::stale_rows( 10 ) as $row ) {
			self::schedule_poll( (int) $row['id'], wp_rand( 5, 120 ) );
		}
		// A 'queued' row whose submit action was lost (or whose PHP process
		// died mid-submit) would otherwise sit forever: it blocks new jobs for
		// the file (has_active), holds its cap reservation and strands any
		// visitor requests. Re-run the byte-identical, idempotent submit.
		foreach ( A11yfy_Jobs::stale_queued_rows( 15 ) as $row ) {
			A11yfy_Jobs::update( (int) $row['id'], array() ); // Touch: one retry per sweep.
			self::schedule_submit_retry( (int) $row['id'], wp_rand( 5, 60 ) );
		}
	}

	/**
	 * Marker option: a low-credit email went out for the CURRENT dip below the
	 * threshold. Edge-triggered (like the web app's maybeNotifyCreditsLow):
	 * one email per crossing — re-armed only when the balance recovers to the
	 * threshold, never by the passage of time. The pre-1.0.0 daily transient
	 * re-sent the same warning every day while the balance stayed low.
	 */
	const LOW_CREDIT_NOTIFIED_OPTION = 'a11yfy_low_credit_notified';

	/**
	 * Hourly low-credit check (§6) — dismissible notice + one email per
	 * threshold crossing.
	 */
	public static function credit_check() {
		if ( ! A11yfy_Settings::is_connected() ) {
			return;
		}
		$threshold = (int) A11yfy_Settings::get( 'low_credit_threshold' );
		// F3: the pending-request resume must run even with the low-credit
		// warning switched off (threshold 0) — only skip the API call when
		// there is nothing to do at all.
		$has_pending = A11yfy_Requests::has_pending();
		$recoverable = A11yfy_Jobs::recoverable_rows();
		if ( $threshold <= 0 && ! $has_pending && ! $recoverable ) {
			return;
		}
		$client  = new A11yfy_ApiClient();
		$balance = $client->balance();
		if ( is_wp_error( $balance ) || ! isset( $balance['credits'] ) ) {
			return;
		}

		set_transient( 'a11yfy_balance', $balance, 15 * MINUTE_IN_SECONDS );
		A11yfy_Guardrails::store_credit_rates( $balance );

		if ( $recoverable ) {
			self::pick_up_late_results( $balance, $recoverable );
		}
		if ( $has_pending ) {
			self::resume_pending( $balance );
		}

		if ( $threshold <= 0 ) {
			return;
		}

		if ( (int) $balance['credits'] >= $threshold ) {
			delete_transient( 'a11yfy_low_credit' );
			// Recovered above the threshold — re-arm, so the NEXT crossing
			// emails again (top-up → new dip → new email).
			delete_option( self::LOW_CREDIT_NOTIFIED_OPTION );
			return;
		}

		set_transient(
			'a11yfy_low_credit',
			array(
				'available'        => (int) $balance['credits'],
				'delegated'        => ! empty( $balance['delegated'] ),
				'billing_org_name' => isset( $balance['billing_org_name'] ) ? (string) $balance['billing_org_name'] : '',
			),
			DAY_IN_SECONDS
		);

		if ( ! get_option( self::LOW_CREDIT_NOTIFIED_OPTION ) ) {
			if ( ! empty( $balance['delegated'] ) ) {
				// Delegated allowance: the recipient cannot top up — the parent
				// organization controls the limit.
				$org  = isset( $balance['billing_org_name'] ) ? (string) $balance['billing_org_name'] : '';
				$org  = '' !== $org ? $org : __( 'your partner organization', 'a11yfy-pdf-accessibility-checker-fixer' );
				$body = sprintf(
					/* translators: 1: remaining delegated pages, 2: parent organization name. */
					_n( "Your a11yfy page allowance is down to %1\$d page. PDF remediation will stop when it reaches zero.\n\nYour pages are provided by %2\$s — ask them to raise your limit, or switch to your own page balance in your a11yfy organization settings.", "Your a11yfy page allowance is down to %1\$d pages. PDF remediation will stop when it reaches zero.\n\nYour pages are provided by %2\$s — ask them to raise your limit, or switch to your own page balance in your a11yfy organization settings.", (int) $balance['credits'], 'a11yfy-pdf-accessibility-checker-fixer' ),
					(int) $balance['credits'],
					$org
				);
			} else {
				$body = sprintf(
					/* translators: 1: page balance, 2: top-up URL. */
					_n( "You have %1\$d a11yfy page left. PDF remediation will stop when you reach zero.\n\nBuy more pages at: %2\$s", "You have %1\$d a11yfy pages left. PDF remediation will stop when you reach zero.\n\nBuy more pages at: %2\$s", (int) $balance['credits'], 'a11yfy-pdf-accessibility-checker-fixer' ),
					(int) $balance['credits'],
					'https://a11yfy.com'
				);
			}
			wp_mail(
				A11yfy_Settings::notify_email(),
				__( '[a11yfy] You are running low on pages', 'a11yfy-pdf-accessibility-checker-fixer' ),
				$body
			);
			update_option( self::LOW_CREDIT_NOTIFIED_OPTION, time(), false );
		}
	}

	/**
	 * Resume parked visitor requests (feature spec 2026-08-03 §3.4): walk the
	 * pending attachments oldest-request-first and enqueue as many jobs as the
	 * fresh balance covers by the rolling worst-case estimate. The hard gate
	 * stays the server-side atomic reserve — a 402 at submit re-parks the
	 * requests (A11yfy_RemediateService::handle_submit_error()).
	 *
	 * @param array $balance Fresh /v1/balance payload.
	 */
	private static function resume_pending( array $balance ) {
		$credits_left = isset( $balance['credits'] ) ? (int) $balance['credits'] : 0;
		if ( $credits_left <= 0 ) {
			return;
		}
		foreach ( A11yfy_Requests::pending_attachments( 20 ) as $attachment_id ) {
			if ( A11yfy_Jobs::has_active( $attachment_id ) ) {
				// A job is already running (e.g. admin fixed it manually) — the
				// terminal action will notify the subscribers either way.
				A11yfy_Requests::set_status_for_attachment( $attachment_id, 'queued' );
				continue;
			}
			$estimate = A11yfy_Guardrails::estimate( array( $attachment_id ) );
			if ( $credits_left < (int) $estimate['max'] ) {
				break; // Oldest-first: do not skip ahead past an unaffordable doc.
			}
			$credits_left -= (int) $estimate['max'];
			A11yfy_Requests::set_status_for_attachment( $attachment_id, 'queued' );
			self::enqueue_remediation( $attachment_id, 'visitor' );
		}
	}

	/**
	 * Cached balance for UI (15 min transient, refreshed by the hourly check;
	 * the Dashboard passes $refresh = true so a fresh top-up shows immediately).
	 *
	 * @param bool $refresh Force an API call.
	 * @return array|null
	 */
	public static function balance( $refresh = false ) {
		$cached = get_transient( 'a11yfy_balance' );
		if ( ! $refresh && is_array( $cached ) ) {
			return $cached;
		}
		if ( ! A11yfy_Settings::is_connected() ) {
			return null;
		}
		$client  = new A11yfy_ApiClient();
		$balance = $client->balance();
		if ( is_wp_error( $balance ) ) {
			return is_array( $cached ) ? $cached : null;
		}
		set_transient( 'a11yfy_balance', $balance, 15 * MINUTE_IN_SECONDS );
		A11yfy_Guardrails::store_credit_rates( $balance );
		return $balance;
	}
}
