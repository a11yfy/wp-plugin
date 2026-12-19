<?php
/**
 * Shallow PHP triage (§14/9): 4-5 cheap checks with the bundled smalot/pdfparser,
 * for uploads that happen with no browser open. The client-side deep scan
 * overwrites this verdict on the next dashboard visit.
 *
 * @package a11yfy
 */

if ( ! defined( 'ABSPATH' ) ) {
	exit;
}

class A11yfy_Triage {

	/**
	 * Runs the shallow triage and stores the result as `_a11yfy_scan` post meta
	 * (origin=php). Never throws; silently skips when the parser can't run.
	 *
	 * @param int $attachment_id Attachment ID.
	 */
	public static function run( $attachment_id ) {
		$file = get_attached_file( $attachment_id );
		if ( ! $file || ! file_exists( $file ) || filesize( $file ) > A11yfy_Guardrails::MAX_BYTES ) {
			return;
		}

		// An authoritative client scan already exists for this exact file → keep it.
		$existing = get_post_meta( $attachment_id, '_a11yfy_scan', true );
		$hash     = hash_file( 'sha256', $file );
		if ( is_array( $existing ) && 'client' === ( isset( $existing['origin'] ) ? $existing['origin'] : '' )
			&& isset( $existing['file_hash'] ) && $existing['file_hash'] === $hash ) {
			return;
		}

		$verdict = self::analyze( $file );
		if ( null === $verdict ) {
			return;
		}

		update_post_meta(
			$attachment_id,
			'_a11yfy_scan',
			array_merge(
				$verdict,
				array(
					'origin'         => 'php',
					'file_hash'      => $hash,
					'engine_version' => 'php-triage-1',
					'scanned_at'     => time(),
				)
			)
		);
		// Indexed verdict meta — drives dashboard stats and the "fix all" target list.
		update_post_meta( $attachment_id, '_a11yfy_risk', $verdict['risk'] );
	}

	/**
	 * @param string $file Absolute path.
	 * @return array|null { tagged, has_lang, marked, scanned_likely, pages, risk, compliant }
	 */
	public static function analyze( $file ) {
		if ( ! self::parser_available() ) {
			return null;
		}

		// smalot parses the whole object graph into PHP objects — peak memory
		// runs at roughly 10-20x the file size. A fatal "Allowed memory size
		// exhausted" cannot be caught, and would kill the upload request or
		// the queue runner — so only parse what comfortably fits; larger files
		// wait for the (authoritative) browser scan.
		if ( ! self::fits_in_memory( (int) filesize( $file ) ) ) {
			return null;
		}

		try {
			$parser = new \Smalot\PdfParser\Parser();
			$pdf    = $parser->parseFile( $file );

			$details = $pdf->getDetails();
			$pages   = isset( $details['Pages'] ) ? (int) $details['Pages'] : count( $pdf->getPages() );

			// Raw object scan: smalot exposes the object graph, not the struct tree (§1.2).
			$has_struct = false;
			$marked     = false;
			$has_lang   = false;
			foreach ( $pdf->getObjects() as $object ) {
				$header = $object->getHeader();
				if ( ! $header ) {
					continue;
				}
				if ( $header->has( 'StructTreeRoot' ) ) {
					$has_struct = true;
				}
				if ( $header->has( 'MarkInfo' ) ) {
					$mark_info = $header->get( 'MarkInfo' );
					if ( is_object( $mark_info ) && method_exists( $mark_info, 'has' ) && $mark_info->has( 'Marked' )
						&& 'true' === strtolower( (string) $mark_info->get( 'Marked' ) ) ) {
						$marked = true;
					}
				}
				if ( $header->has( 'Lang' ) && '' !== trim( (string) $header->get( 'Lang' ) ) ) {
					$has_lang = true;
				}
			}

			// Scanned heuristic: most pages carry no extractable text. Text
			// extraction is the expensive part — sample at most 12 pages,
			// evenly spread, instead of walking a 500-page document.
			$empty_pages = 0;
			$all_pages   = $pdf->getPages();
			$page_list   = $all_pages;
			if ( count( $all_pages ) > 12 ) {
				$page_list = array();
				$step      = count( $all_pages ) / 12;
				for ( $i = 0; $i < 12; $i++ ) {
					$page_list[] = $all_pages[ (int) floor( $i * $step ) ];
				}
			}
			foreach ( $page_list as $page ) {
				$text = '';
				try {
					$text = $page->getText();
				} catch ( \Exception $e ) { // phpcs:ignore Generic.CodeAnalysis.EmptyStatement
					// Extraction failure counts as empty.
				}
				if ( strlen( trim( $text ) ) < 10 ) {
					++$empty_pages;
				}
			}
			$page_count     = max( 1, count( $page_list ) );
			$scanned_likely = ( $empty_pages / $page_count ) >= 0.6;

			$tagged = $has_struct && $marked;
			if ( $tagged && $has_lang ) {
				$risk = 'medium'; // Shallow pass ≠ compliant — the deep scan decides.
			} elseif ( $tagged ) {
				$risk = 'high';
			} else {
				$risk = 'critical';
			}

			return array(
				'tagged'         => $tagged,
				'has_lang'       => $has_lang,
				'marked'         => $marked,
				'scanned_likely' => $scanned_likely,
				'pages'          => $pages > 0 ? $pages : count( $all_pages ),
				'risk'           => $risk,
				'score'          => null,   // Shallow triage never produces a score.
				'compliant'      => false,  // Only the deep client scan may mark green (§13.4).
			);
		} catch ( \Throwable $e ) {
			return null;
		}
	}

	/**
	 * Is there enough PHP memory headroom to parse a file of this size?
	 *
	 * @param int $bytes File size.
	 * @return bool
	 */
	public static function fits_in_memory( $bytes ) {
		if ( function_exists( 'wp_raise_memory_limit' ) ) {
			wp_raise_memory_limit( 'admin' );
		}
		$limit = function_exists( 'wp_convert_hr_to_bytes' )
			? wp_convert_hr_to_bytes( (string) ini_get( 'memory_limit' ) )
			: (int) ini_get( 'memory_limit' );
		if ( $limit <= 0 ) {
			return true; // -1 = unlimited.
		}
		$headroom = $limit - memory_get_usage( true );
		/**
		 * Estimated peak-memory multiplier of the PHP triage parse.
		 *
		 * @param int $factor Default 20.
		 */
		$factor = max( 1, (int) apply_filters( 'a11yfy_triage_memory_factor', 20 ) );
		return $bytes * $factor < $headroom;
	}

	/**
	 * Bundled parser + required extensions present?
	 */
	public static function parser_available() {
		if ( ! extension_loaded( 'zlib' ) || ! function_exists( 'mb_strlen' ) || ! function_exists( 'iconv' ) ) {
			return false;
		}
		if ( class_exists( '\Smalot\PdfParser\Parser' ) ) {
			return true;
		}
		$src = A11YFY_PLUGIN_DIR . 'vendor/pdfparser/src/';
		if ( ! file_exists( $src . 'Smalot/PdfParser/Parser.php' ) ) {
			return false;
		}
		// Minimal PSR-4 autoloader — the bundled alt_autoload declares an
		// unprefixed global function, which could collide with other plugins.
		spl_autoload_register(
			function ( $class ) use ( $src ) {
				if ( 0 === strpos( $class, 'Smalot\\PdfParser\\' ) ) {
					$path = $src . str_replace( '\\', '/', $class ) . '.php';
					if ( file_exists( $path ) ) {
						require_once $path;
					}
				}
			}
		);
		return class_exists( '\Smalot\PdfParser\Parser' );
	}
}
