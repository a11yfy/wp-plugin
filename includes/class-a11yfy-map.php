<?php
/**
 * Remediation map repository (§5.3): original attachment → remediated file,
 * backup path, hash-gate ("already remediated this exact file → skip").
 *
 * @package a11yfy
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

class A11yfy_Map {

	public static function table() {
		global $wpdb;
		return $wpdb->prefix . 'a11yfy_map';
	}

	public static function for_attachment( $attachment_id ) {
		global $wpdb;
		return $wpdb->get_row( // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- custom plugin table.
			$wpdb->prepare( 'SELECT * FROM %i WHERE attachment_id = %d', self::table(), $attachment_id ),
			ARRAY_A
		);
	}

	/**
	 * Front-end read path (URL filters): object-cached — with a persistent
	 * object cache the per-attachment lookup costs no query at all. `false`
	 * (no row) is cached as 0. Invalidated by upsert() / delete().
	 *
	 * @param int $attachment_id Attachment.
	 * @return array|null Row.
	 */
	public static function for_attachment_cached( $attachment_id ) {
		$key    = 'map_' . (int) $attachment_id;
		$cached = wp_cache_get( $key, 'a11yfy' );
		if ( false !== $cached ) {
			return is_array( $cached ) ? $cached : null;
		}
		$row = self::for_attachment( $attachment_id );
		wp_cache_set( $key, $row ? $row : 0, 'a11yfy', HOUR_IN_SECONDS );
		return $row;
	}

	/**
	 * Map rows for many attachments in one query (content filter).
	 *
	 * @param int[] $attachment_ids IDs.
	 * @return array<int,array> Rows keyed by attachment ID.
	 */
	public static function for_attachments( array $attachment_ids ) {
		global $wpdb;
		$ids = array_values( array_unique( array_filter( array_map( 'intval', $attachment_ids ) ) ) );
		if ( ! $ids ) {
			return array();
		}
		$rows = $wpdb->get_results( // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- custom plugin table.
			$wpdb->prepare(
				'SELECT * FROM %i WHERE attachment_id IN (' . implode( ',', array_fill( 0, count( $ids ), '%d' ) ) . ')', // phpcs:ignore WordPress.DB.PreparedSQLPlaceholders.UnfinishedPrepare,WordPress.DB.PreparedSQL.InterpolatedNotPrepared -- placeholder list built from the count.
				array_merge( array( self::table() ), $ids )
			),
			ARRAY_A
		);
		$out  = array();
		foreach ( (array) $rows as $row ) {
			$out[ (int) $row['attachment_id'] ] = $row;
		}
		return $out;
	}

	/**
	 * Upsert the (unique per attachment) map row.
	 */
	public static function upsert( $attachment_id, array $fields ) {
		global $wpdb;
		wp_cache_delete( 'map_' . (int) $attachment_id, 'a11yfy' );
		$existing = self::for_attachment( $attachment_id );
		if ( $existing ) {
			$wpdb->update( self::table(), $fields, array( 'attachment_id' => (int) $attachment_id ) ); // phpcs:ignore WordPress.DB.DirectDatabaseQuery
			return (int) $existing['id'];
		}
		$fields['attachment_id'] = (int) $attachment_id;
		$wpdb->insert( self::table(), $fields ); // phpcs:ignore WordPress.DB.DirectDatabaseQuery
		return (int) $wpdb->insert_id;
	}

	public static function delete( $attachment_id ) {
		global $wpdb;
		wp_cache_delete( 'map_' . (int) $attachment_id, 'a11yfy' );
		$wpdb->delete( self::table(), array( 'attachment_id' => (int) $attachment_id ) ); // phpcs:ignore WordPress.DB.DirectDatabaseQuery
	}

	/**
	 * Hash-gate (§14/16): was this exact file content already remediated?
	 * Protects against re-billing after the 24h idempotency TTL expires.
	 */
	public static function already_remediated( $attachment_id, $file_hash ) {
		$row = self::for_attachment( $attachment_id );
		if ( ! $row || 'active' !== $row['status'] ) {
			return false;
		}
		// Matches either the input we remediated or the output we produced.
		return ( $row['original_hash'] === $file_hash || $row['remediated_hash'] === $file_hash );
	}

	/**
	 * Dashboard counters.
	 *
	 * @return array { remediated: int }
	 */
	public static function counts() {
		global $wpdb;
		return array(
			'remediated' => (int) $wpdb->get_var( $wpdb->prepare( "SELECT COUNT(*) FROM %i WHERE status = 'active'", self::table() ) ), // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- custom plugin table.
		);
	}

	/**
	 * All rows (uninstall / bulk restore).
	 */
	public static function all() {
		global $wpdb;
		return $wpdb->get_results( $wpdb->prepare( 'SELECT * FROM %i', self::table() ), ARRAY_A ); // phpcs:ignore WordPress.DB.DirectDatabaseQuery -- custom plugin table.
	}
}
