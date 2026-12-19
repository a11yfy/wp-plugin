<?php
/**
 * Short-lived cross-request mutex.
 *
 * MySQL/MariaDB named locks (GET_LOCK) when available — released automatically
 * if the PHP process dies. Fallback (other DB drivers, e.g. SQLite): an
 * add_option() row (unique option_name = atomic INSERT) with an expiry, so a
 * crashed holder cannot block forever.
 *
 * @package a11yfy
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

class A11yfy_Lock {

	/**
	 * @param string $name    Lock name (prefixed internally).
	 * @param int    $timeout Seconds to wait for the lock.
	 * @return bool Whether the lock was acquired.
	 */
	public static function acquire( $name, $timeout = 10 ) {
		global $wpdb;
		$key = self::key( $name );
		$got = $wpdb->get_var( $wpdb->prepare( 'SELECT GET_LOCK(%s, %d)', $key, $timeout ) ); // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- named lock, no caching possible.
		if ( null !== $got && '' !== $got && false !== $got ) {
			return '1' === (string) $got;
		}
		// Fallback: option-row lock with a 60 s expiry.
		$option   = 'a11yfy_lock_' . md5( $key );
		$deadline = time() + max( 0, (int) $timeout );
		do {
			$wpdb->query( // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- atomic insert is the lock.
				$wpdb->prepare(
					"DELETE FROM {$wpdb->options} WHERE option_name = %s AND CAST(option_value AS UNSIGNED) < %d",
					$option,
					time()
				)
			);
			if ( add_option( $option, (string) ( time() + 60 ), '', false ) ) {
				return true;
			}
			usleep( 200000 );
		} while ( time() < $deadline );
		return false;
	}

	/**
	 * @param string $name Lock name.
	 */
	public static function release( $name ) {
		global $wpdb;
		$key = self::key( $name );
		$res = $wpdb->get_var( $wpdb->prepare( 'SELECT RELEASE_LOCK(%s)', $key ) ); // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- named lock.
		if ( null === $res || '' === $res ) {
			delete_option( 'a11yfy_lock_' . md5( $key ) );
		}
	}

	private static function key( $name ) {
		global $wpdb;
		// Scope to this site (multisite / shared DB servers).
		return substr( 'a11yfy:' . $wpdb->prefix . ':' . $name, 0, 64 );
	}
}
