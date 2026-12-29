/**
 * a11yfy admin orchestrator: batch client-side scanning via the engine worker,
 * dashboard job list refresh, media row actions.
 *
 * The heavy engine (pdf.js + pdf-lib) lives in assets/js/dist/ and runs inside
 * a dedicated Web Worker — the admin UI never blocks (§13.4).
 */
/* global a11yfyAdmin */
( function () {
	'use strict';

	if ( typeof a11yfyAdmin === 'undefined' ) {
		return;
	}

	var worker = null;
	var workerSeq = 0;
	var pending = {};

	// Two user-facing remediation types only (technical | full); legacy rows
	// may still hold raw pipeline values (in-place | rebuild | overlay).
	function treatmentLabel( treatment ) {
		if ( ! treatment || 'noop' === treatment ) {
			return '';
		}
		if ( 'technical' === treatment || 'in-place' === treatment ) {
			return a11yfyAdmin.i18n.treatmentTechnical;
		}
		return a11yfyAdmin.i18n.treatmentFull;
	}

	// A crashed or wedged worker (out-of-memory on a huge PDF, a pdf.js
	// infinite loop on a malformed file) must fail the scan of THAT file, not
	// hang the whole batch forever: every analysis has a deadline, and a
	// worker error rejects everything in flight and starts a fresh worker.
	var WORKER_TIMEOUT_MS = 180000;

	function failAllPending( reason ) {
		Object.keys( pending ).forEach( function ( key ) {
			var entry = pending[ key ];
			delete pending[ key ];
			window.clearTimeout( entry.timer );
			entry.reject( new Error( reason ) );
		} );
	}

	function resetWorker( reason ) {
		if ( worker ) {
			worker.terminate();
			worker = null;
		}
		failAllPending( reason );
	}

	function getWorker() {
		if ( ! worker ) {
			worker = new Worker( a11yfyAdmin.workerUrl );
			worker.onmessage = function ( event ) {
				var msg = event.data || {};
				var entry = pending[ msg.id ];
				if ( ! entry ) {
					return;
				}
				delete pending[ msg.id ];
				window.clearTimeout( entry.timer );
				if ( msg.error ) {
					entry.reject( new Error( msg.error ) );
				} else {
					entry.resolve( msg.report );
				}
			};
			worker.onerror = function ( event ) {
				if ( event && event.preventDefault ) {
					event.preventDefault();
				}
				resetWorker( 'worker_error' );
			};
			worker.onmessageerror = function () {
				resetWorker( 'worker_message_error' );
			};
		}
		return worker;
	}

	function analyzeInWorker( buffer ) {
		return new Promise( function ( resolve, reject ) {
			var id = ++workerSeq;
			var timer = window.setTimeout( function () {
				if ( pending[ id ] ) {
					resetWorker( 'worker_timeout' );
				}
			}, WORKER_TIMEOUT_MS );
			pending[ id ] = { resolve: resolve, reject: reject, timer: timer };
			try {
				getWorker().postMessage( { id: id, buffer: buffer }, [ buffer ] );
			} catch ( e ) {
				delete pending[ id ];
				window.clearTimeout( timer );
				reject( e );
			}
		} );
	}

	function sprintf( template ) {
		var args = Array.prototype.slice.call( arguments, 1 );
		var i = 0;
		return template.replace( /%(\d+\$)?[ds]/g, function ( match, pos ) {
			var index = pos ? parseInt( pos, 10 ) - 1 : i++;
			return String( args[ index ] );
		} );
	}

	// admin-ajax answers non-JSON on fatal errors, expired sessions ("0",
	// "-1") and proxy error pages — normalize every failure to the
	// { success: false } shape the callers already handle, so no promise
	// chain dies with an unhandled rejection and a button stays disabled.
	function asJSON( response ) {
		return response.text().then( function ( text ) {
			try {
				var data = JSON.parse( text );
				return data && 'object' === typeof data ? data : { success: false, data: { message: a11yfyAdmin.i18n.error } };
			} catch ( e ) {
				return { success: false, data: { message: a11yfyAdmin.i18n.error, status: response.status } };
			}
		} );
	}

	function networkFailure() {
		return { success: false, data: { message: a11yfyAdmin.i18n.error } };
	}

	function post( action, fields ) {
		var body = new FormData();
		body.append( 'action', action );
		body.append( 'nonce', a11yfyAdmin.nonce );
		Object.keys( fields || {} ).forEach( function ( key ) {
			body.append( key, fields[ key ] );
		} );
		return fetch( a11yfyAdmin.ajaxUrl, { method: 'POST', credentials: 'same-origin', body: body } )
			.then( asJSON, networkFailure );
	}

	function getJSON( params ) {
		var url = a11yfyAdmin.ajaxUrl + '?' + new URLSearchParams(
			Object.assign( { nonce: a11yfyAdmin.nonce }, params )
		).toString();
		return fetch( url, { credentials: 'same-origin' } )
			.then( asJSON, networkFailure );
	}

	// Shared helper (hash.js): SubtleCrypto with a pure-JS fallback for
	// insecure (plain-HTTP) admin origins where crypto.subtle is undefined.
	var sha256hex = window.a11yfyHash.sha256hex;

	/**
	 * Fetch the PDF bytes: direct same-origin fetch first (zero PHP overhead),
	 * admin-ajax proxy as CORS fallback (§13.4).
	 */
	async function fetchPdf( item ) {
		try {
			// no-store: the HTTP cache may hold stale bytes (e.g. the file was
			// restored/replaced on disk) — the hash gate would reject those.
			var response = await fetch( item.url, { credentials: 'same-origin', cache: 'no-store' } );
			if ( response.ok ) {
				return await response.arrayBuffer();
			}
		} catch ( e ) {
			// Cross-origin/CDN — fall through to the proxy.
		}
		var proxied = await fetch(
			a11yfyAdmin.ajaxUrl + '?' + new URLSearchParams( {
				action: 'a11yfy_fetch_pdf',
				nonce: a11yfyAdmin.nonce,
				id: item.id,
			} ).toString(),
			{ credentials: 'same-origin', cache: 'no-store' }
		);
		if ( ! proxied.ok ) {
			throw new Error( 'fetch failed: ' + proxied.status );
		}
		return await proxied.arrayBuffer();
	}

	// ── Announcements, busy state, plural helper ────────────────────────────

	// Singular/plural pair following the localized-string convention
	// (fooOne / foo): the one-form is used for exactly 1.
	function plural( count, one, other ) {
		return 1 === count ? sprintf( one, count ) : sprintf( other, count );
	}

	var liveTimer = null;

	/**
	 * Announce a status change through the page's ONE polite live region
	 * (#a11yfy-live, server-rendered at load on the Dashboard). Elsewhere
	 * (Media Library) WordPress core's wp.a11y.speak region is used — it is
	 * also created at page load (common.js depends on wp-a11y).
	 *
	 * @param {string}  message Text to announce.
	 * @param {boolean} isError Error styling for the visible region.
	 */
	function announce( message, isError ) {
		if ( ! message ) {
			return;
		}
		var region = document.getElementById( 'a11yfy-live' );
		if ( region ) {
			region.classList.toggle( 'is-error', !! isError );
			// Clear first so an identical repeated message is read again.
			region.textContent = '';
			window.clearTimeout( liveTimer );
			liveTimer = window.setTimeout( function () {
				region.textContent = message;
			}, 100 );
			return;
		}
		if ( window.wp && window.wp.a11y && window.wp.a11y.speak ) {
			window.wp.a11y.speak( message, 'polite' );
		}
	}

	/**
	 * Errors: the Dashboard has a visible status line (the live region); the
	 * Media Library has no visible spot of ours — a modal alert is the only
	 * reliably perceivable channel there.
	 */
	function reportError( message ) {
		message = message || a11yfyAdmin.i18n.error;
		if ( document.getElementById( 'a11yfy-live' ) ) {
			announce( message, true );
		} else {
			window.alert( message );
		}
	}

	/**
	 * Busy/inert state without `disabled`: the control stays focusable (a
	 * disabled button drops keyboard focus to <body>), the state is exposed
	 * via aria-disabled/aria-busy and a text change — never by opacity.
	 */
	function setBusy( btn, busy ) {
		if ( busy ) {
			if ( ! btn.hasAttribute( 'data-a11yfy-label' ) ) {
				btn.setAttribute( 'data-a11yfy-label', btn.textContent );
			}
			btn.textContent = a11yfyAdmin.i18n.working;
			btn.setAttribute( 'aria-disabled', 'true' );
			btn.setAttribute( 'aria-busy', 'true' );
			return;
		}
		if ( btn.hasAttribute( 'data-a11yfy-label' ) ) {
			btn.textContent = btn.getAttribute( 'data-a11yfy-label' );
			btn.removeAttribute( 'data-a11yfy-label' );
		}
		btn.removeAttribute( 'aria-disabled' );
		btn.removeAttribute( 'aria-busy' );
	}

	function isInert( btn ) {
		return 'true' === btn.getAttribute( 'aria-disabled' );
	}

	// A message (and focus target) carried across a page reload, so the
	// result of an action that reloads the page is still announced and the
	// keyboard user does not land at the top of the document.
	var FLASH_KEY = 'a11yfyFlash';

	function setFlash( message, focusSelector ) {
		try {
			window.sessionStorage.setItem( FLASH_KEY, JSON.stringify( { message: message, focus: focusSelector || '' } ) );
		} catch ( e ) {
			// Storage unavailable (privacy mode) — the reload just stays silent.
		}
	}

	function consumeFlash() {
		var flash = null;
		try {
			flash = JSON.parse( window.sessionStorage.getItem( FLASH_KEY ) || 'null' );
			window.sessionStorage.removeItem( FLASH_KEY );
		} catch ( e ) {
			return;
		}
		if ( ! flash ) {
			return;
		}
		if ( flash.focus ) {
			var target = document.querySelector( flash.focus );
			if ( target ) {
				target.focus();
			}
		}
		// After wp-a11y created its regions (domReady) and focus settled.
		window.setTimeout( function () {
			announce( flash.message );
		}, 500 );
	}

	// ── Batch scan loop ─────────────────────────────────────────────────────

	var scanning = false;

	// The visible progress line is NOT a live region (it changes per file —
	// far too chatty); start and end are announced via announce().
	function setProgress( progressEl, text ) {
		if ( progressEl ) {
			progressEl.textContent = text;
		}
	}

	/**
	 * @param {Element|null} progressEl Status line (dashboard only).
	 * @param {boolean}      auto       Background run: no page reload at the
	 *                                  end, the PDF table refreshes in place.
	 */
	async function runScan( progressEl, auto ) {
		if ( scanning ) {
			return;
		}
		scanning = true;
		var done = 0;
		var failed = 0;
		// Loop guard: a file whose report the server rejects (e.g. hash gate)
		// stays "stale" and would be served in every batch — try each id once.
		var attempted = {};

		try {
			for ( ;; ) {
				var batchResponse = await getJSON( { action: 'a11yfy_scan_batch' } );
				var allItems = batchResponse && batchResponse.success ? batchResponse.data.items : [];
				var items = allItems.filter( function ( it ) { return ! attempted[ it.id ]; } );
				if ( ! items.length ) {
					break;
				}

				for ( var i = 0; i < items.length; i++ ) {
					var item = items[ i ];
					attempted[ item.id ] = true;
					setProgress( progressEl, sprintf( a11yfyAdmin.i18n.scanning, done + 1, done + items.length - i ) );
					try {
						var buffer = await fetchPdf( item );
						// Hash BEFORE transferring the buffer to the worker.
						var hash = await sha256hex( buffer );
						var report = await analyzeInWorker( buffer );
						report.fileHash = hash;
						var saved = await post( 'a11yfy_save_scan', {
							id: item.id,
							report: JSON.stringify( report ),
						} );
						if ( ! saved || ! saved.success ) {
							failed++;
						}
					} catch ( err ) {
						failed++;
						window.console && console.warn( sprintf( a11yfyAdmin.i18n.scanFailed, item.filename ), err );
						// Tell the server so a permanently failing file is parked
						// in the weekly retry window (two-strike, server-side)
						// instead of being re-scanned on every page load.
						post( 'a11yfy_scan_failed', { id: item.id, code: 'client' } ).catch( function () {} );
					}
					done++;
				}
			}

			if ( done || ! auto ) {
				var finalText = done
					? plural( done, a11yfyAdmin.i18n.scanDoneOne, a11yfyAdmin.i18n.scanDone )
						+ ( failed ? ' ' + plural( failed, a11yfyAdmin.i18n.scanFailedCountOne, a11yfyAdmin.i18n.scanFailedCount ) : '' )
					: a11yfyAdmin.i18n.noPdfs;
				setProgress( progressEl, finalText );
				if ( done && ! auto ) {
					// The page reloads — announce (and refocus the button) after it.
					setFlash( finalText, '#a11yfy-scan-btn' );
				} else if ( progressEl ) {
					announce( finalText );
				}
			}
			if ( done && ! auto ) {
				window.setTimeout( function () { window.location.reload(); }, 1500 );
			}
			if ( done && auto ) {
				loadPdfs( false ); // Refresh the dashboard table in place (no-op elsewhere).
			}
		} finally {
			scanning = false;
		}
	}

	// ── Background auto-scan (§7): no button press needed ───────────────────

	function autoScan() {
		runScan( document.getElementById( 'a11yfy-scan-progress' ), true );
	}

	/**
	 * Deep-scan fresh uploads immediately: when the media uploader finishes a
	 * queue (Media Library grid / media-new), the batch endpoint hands back
	 * any new stale PDFs and the engine runs on them right away.
	 */
	function watchUploader( retries ) {
		var uploader = window.wp && window.wp.Uploader && window.wp.Uploader.queue;
		if ( ! uploader ) {
			if ( retries > 0 ) {
				window.setTimeout( function () { watchUploader( retries - 1 ); }, 2000 );
			}
			return;
		}
		uploader.on( 'reset', function () {
			// 'reset' fires when the upload queue drains.
			window.setTimeout( autoScan, 1000 );
		} );
	}

	// ── Dashboard wiring ────────────────────────────────────────────────────

	function renderJobs( data ) {
		var container = document.getElementById( 'a11yfy-jobs' );
		var table = document.getElementById( 'a11yfy-jobs-table' );
		if ( ! container || ! table ) {
			return;
		}
		var tbody = table.querySelector( 'tbody' );
		tbody.textContent = '';

		if ( ! data.jobs.length ) {
			var emptyCell = document.createElement( 'td' );
			// Span every column so the message is not squeezed into column 1.
			emptyCell.colSpan = table.querySelectorAll( 'thead th' ).length || 1;
			emptyCell.textContent = container.getAttribute( 'data-empty' );
			tbody.appendChild( document.createElement( 'tr' ) ).appendChild( emptyCell );
			return;
		}

		data.jobs.forEach( function ( job ) {
			var tr = document.createElement( 'tr' );

			var file = document.createElement( 'td' );
			file.textContent = job.file_name;
			tr.appendChild( file );

			// Best-effort: done, de a kimenet nem teljes PDF/UA-1 (compliant=0) —
			// külön chip + magyarázó title, a kredit-oszlopban 0 jön a szervertől.
			var bestEffort = 'done' === job.status && 0 === job.compliant;

			var status = document.createElement( 'td' );
			// Raw job status codes are machine values — show the localized label.
			var statusLabels = a11yfyAdmin.i18n.jobStatus || {};
			status.textContent = bestEffort
				? a11yfyAdmin.i18n.bestEffort
				: ( statusLabels[ job.status ] || statusLabels.unknown || job.status );
			status.className = 'a11yfy-status a11yfy-status--' + ( bestEffort ? 'besteffort' : job.status );
			if ( bestEffort ) {
				status.title = a11yfyAdmin.i18n.bestEffortNote;
			}
			tr.appendChild( status );

			var result = document.createElement( 'td' );
			if ( 'done' === job.status && null !== job.before_issues ) {
				result.textContent = job.before_issues + ( bestEffort ? ' → ⚠' : ' → ✓' ) + ( treatmentLabel( job.treatment ) ? ' (' + treatmentLabel( job.treatment ) + ')' : '' );
				if ( bestEffort ) {
					// Visible explanation (a title tooltip is unreachable for
					// keyboard and touch users and unreliable for screen readers).
					var note = document.createElement( 'span' );
					note.className = 'a11yfy-cell-note';
					note.textContent = a11yfyAdmin.i18n.bestEffortNote;
					result.appendChild( document.createElement( 'br' ) );
					result.appendChild( note );
				}
			} else if ( job.error_message ) {
				result.textContent = job.error_message;
				if ( job.support_note ) {
					var support = document.createElement( 'span' );
					support.className = 'a11yfy-cell-note';
					support.textContent = job.support_note;
					result.appendChild( document.createElement( 'br' ) );
					result.appendChild( support );
				}
			} else {
				result.textContent = '—';
			}
			if ( job.can_recheck ) {
				var recheck = actionButton( 'a11yfy-recheck', job.attachment_id, a11yfyAdmin.i18n.recheck );
				recheck.setAttribute( 'aria-label', sprintf( a11yfyAdmin.i18n.recheckFor, job.file_name ) );
				result.appendChild( document.createElement( 'br' ) );
				result.appendChild( recheck );
			}
			tr.appendChild( result );

			var credits = document.createElement( 'td' );
			credits.textContent = null === job.credits_used ? '—' : String( job.credits_used );
			tr.appendChild( credits );

			tbody.appendChild( tr );
		} );
	}

	function pollJobs() {
		getJSON( { action: 'a11yfy_status' } ).then( function ( response ) {
			if ( response && response.success ) {
				renderJobs( response.data );
				// Heartbeat polling while the dashboard is open (§4): denser when
				// jobs are actually running.
				window.setTimeout( pollJobs, response.data.active > 0 ? 10000 : 60000 );
			}
		} ).catch( function () {
			window.setTimeout( pollJobs, 60000 );
		} );
	}

	/** One-off jobs refresh after an action (the poll loop keeps its own timer). */
	function refreshJobs() {
		if ( ! document.getElementById( 'a11yfy-jobs' ) ) {
			return;
		}
		getJSON( { action: 'a11yfy_status' } ).then( function ( response ) {
			if ( response && response.success ) {
				renderJobs( response.data );
			}
		} );
	}

	// ── Dashboard PDF table (status chips act as filters) ──────────────────

	var pdfTable = {
		paged: 1,
		total: 0,
		loading: false,
	};

	function activeStatuses() {
		return Array.prototype.map.call(
			document.querySelectorAll( '#a11yfy-filters .a11yfy-chip.is-active' ),
			function ( chip ) { return chip.getAttribute( 'data-status' ); }
		);
	}

	// Real <button>s: these controls act in place, they do not navigate.
	function actionButton( className, id, label ) {
		var btn = document.createElement( 'button' );
		btn.type = 'button';
		btn.className = 'button button-small ' + className;
		btn.setAttribute( 'data-id', String( id ) );
		btn.setAttribute( 'data-nonce', a11yfyAdmin.nonce );
		btn.textContent = label;
		return btn;
	}

	/**
	 * Inert Fix button: stays focusable (aria-disabled instead of disabled)
	 * so keyboard and screen-reader users can reach it and hear WHY it is
	 * unavailable — the reason is visible text linked via aria-describedby.
	 */
	function lockedButton( describedBy ) {
		var btn = document.createElement( 'button' );
		btn.type = 'button';
		btn.className = 'button button-small a11yfy-remediate--locked';
		btn.setAttribute( 'aria-disabled', 'true' );
		if ( describedBy ) {
			btn.setAttribute( 'aria-describedby', describedBy );
		}
		var icon = document.createElement( 'span' );
		icon.setAttribute( 'aria-hidden', 'true' );
		icon.textContent = '🔒 ';
		btn.appendChild( icon );
		btn.appendChild( document.createTextNode( a11yfyAdmin.i18n.fix ) );
		return btn;
	}

	// Controls a focused element can be matched by across a re-render.
	var ROW_CONTROLS = [ 'a11yfy-remediate--locked', 'a11yfy-remediate', 'a11yfy-restore', 'a11yfy-reapply', 'a11yfy-details-link', 'a11yfy-file-link' ];
	var FOCUSABLE = 'a[href], button, [tabindex]:not([tabindex="-1"])';

	/** Remember where keyboard focus sits inside the table body, if it does. */
	function captureRowFocus( tbody ) {
		var active = document.activeElement;
		if ( ! active || active === tbody || ! tbody.contains( active ) ) {
			return null;
		}
		var row = active.closest( 'tr' );
		var control = '';
		ROW_CONTROLS.some( function ( cls ) {
			if ( active.classList.contains( cls ) ) {
				control = cls;
				return true;
			}
			return false;
		} );
		return {
			id: row ? row.getAttribute( 'data-a11yfy-id' ) : '',
			index: row ? Array.prototype.indexOf.call( tbody.rows, row ) : 0,
			control: control,
		};
	}

	/**
	 * Put focus back on the equivalent control after the tbody was rebuilt:
	 * same control in the same row → the row's first focusable → the row now
	 * at the same position → the table itself (never <body>).
	 */
	function restoreRowFocus( tbody, saved ) {
		if ( ! saved ) {
			return;
		}
		var row = saved.id ? tbody.querySelector( 'tr[data-a11yfy-id="' + saved.id + '"]' ) : null;
		var target = null;
		if ( row && saved.control ) {
			target = row.querySelector( '.' + saved.control );
		}
		if ( ! target && row ) {
			target = row.querySelector( FOCUSABLE );
		}
		if ( ! target && tbody.rows.length ) {
			var near = tbody.rows[ Math.min( saved.index, tbody.rows.length - 1 ) ];
			target = near.querySelector( FOCUSABLE );
		}
		if ( ! target ) {
			target = tbody.closest( 'table' );
			target.setAttribute( 'tabindex', '-1' );
		}
		target.focus();
	}

	function renderPdfRows( items, append ) {
		var tbody = document.querySelector( '#a11yfy-pdfs-table tbody' );
		var savedFocus = null;
		if ( ! append ) {
			savedFocus = captureRowFocus( tbody );
			tbody.textContent = '';
		}
		var lockedNote = document.getElementById( 'a11yfy-fix-locked-note' );
		items.forEach( function ( item ) {
			var tr = document.createElement( 'tr' );

			var file = document.createElement( 'td' );
			if ( item.url ) {
				var link = document.createElement( 'a' );
				link.href = item.url;
				link.target = '_blank';
				link.rel = 'noopener';
				link.className = 'a11yfy-file-link';
				link.textContent = item.filename;
				file.appendChild( link );
			} else {
				file.textContent = item.filename;
			}
			tr.appendChild( file );

			var status = document.createElement( 'td' );
			status.innerHTML = item.badge; // Server-rendered badge_html (trusted).
			if ( item.tampered ) {
				// The remediated bytes were rewritten by another program
				// (optimizer/FTP) — the "Remediated" badge alone would mislead.
				var warn = document.createElement( 'span' );
				warn.className = 'a11yfy-badge a11yfy-badge--err';
				warn.textContent = '⚠ ' + a11yfyAdmin.i18n.tampered;
				status.appendChild( document.createTextNode( ' ' ) );
				status.appendChild( warn );
			}
			// Why the Fix affordance is inert / needs confirmation: visible
			// text in the Status cell, referenced by the button's
			// aria-describedby (a title tooltip alone is not perceivable for
			// keyboard and most screen-reader users).
			var reasonId = '';
			if ( item.blocked_msg && ( item.blocked || item.remediate_signed ) ) {
				reasonId = 'a11yfy-reason-' + item.id;
				var reason = document.createElement( 'span' );
				reason.className = 'a11yfy-badge__reason';
				reason.id = reasonId;
				reason.textContent = item.blocked_msg;
				status.appendChild( document.createTextNode( ' ' ) );
				status.appendChild( reason );
			}
			tr.appendChild( status );

			var actions = document.createElement( 'td' );
			actions.className = 'a11yfy-row-actions';
			if ( item.reapply ) {
				actions.appendChild( actionButton( 'a11yfy-reapply button-primary', item.id, a11yfyAdmin.i18n.reapply ) );
			}
			if ( item.blocked ) {
				// Unsendable document (password/XFA/portfolio): keep the Fix
				// affordance visible but inert, described by the reason.
				actions.appendChild( lockedButton( reasonId ) );
			} else if ( item.remediate_signed ) {
				// Digitally signed: ACTIVE Fix button — the delegated click
				// handler asks for confirmation before queueing (the signature
				// becomes invalid).
				var signedBtn = actionButton( 'a11yfy-remediate button-primary', item.id, a11yfyAdmin.i18n.fix );
				signedBtn.setAttribute( 'data-signed', '1' );
				if ( reasonId ) {
					signedBtn.setAttribute( 'aria-describedby', reasonId );
				}
				actions.appendChild( signedBtn );
			} else if ( item.remediate ) {
				actions.appendChild( actionButton( 'a11yfy-remediate button-primary', item.id, a11yfyAdmin.i18n.fix ) );
			} else if ( item.remediate_locked ) {
				// Not connected: visible-but-inert Fix, described by the
				// server-rendered "connect your account" note above the table.
				actions.appendChild( lockedButton( lockedNote ? lockedNote.id : '' ) );
			}
			// Server-formatted credit estimate — only sent for rows with a
			// live Fix affordance (never for blocked/compliant files).
			if ( item.estimate && ( item.remediate || item.remediate_signed || item.remediate_locked ) ) {
				var estimate = document.createElement( 'span' );
				estimate.className = 'a11yfy-credit-est';
				estimate.textContent = item.estimate;
				actions.appendChild( estimate );
			}
			if ( item.restore ) {
				actions.appendChild( actionButton( 'a11yfy-restore', item.id, a11yfyAdmin.i18n.restore ) );
			}
			// Detail page link — the page live-scans, so it is meaningful even
			// for files with no stored verdict yet.
			var details = document.createElement( 'a' );
			details.href = a11yfyAdmin.docUrl + '&id=' + item.id;
			details.className = 'button button-small a11yfy-details-link';
			details.textContent = a11yfyAdmin.i18n.details;
			actions.appendChild( details );
			tr.appendChild( actions );

			tr.setAttribute( 'data-a11yfy-id', String( item.id ) );
			tr.setAttribute( 'data-edit-url', item.edit_url || '' );
			tbody.appendChild( tr );
		} );
		restoreRowFocus( tbody, savedFocus );
	}

	// Plain-language issue details now live on the per-document detail page
	// (admin.php?page=a11yfy-document&id=N) — the expandable row is gone.

	function loadPdfs( append ) {
		if ( ! document.getElementById( 'a11yfy-pdfs-table' ) ) {
			return;
		}
		// "Load more" waits for the running request; a refresh (filter change,
		// scan finished) supersedes it — the older response is discarded, so a
		// slow first answer can never overwrite the newer filter's rows.
		if ( append && pdfTable.loading ) {
			return;
		}
		var seq = ( pdfTable.seq = ( pdfTable.seq || 0 ) + 1 );
		pdfTable.loading = true;
		var paged = append ? pdfTable.paged + 1 : 1;

		getJSON( {
			action: 'a11yfy_list_pdfs',
			statuses: activeStatuses().join( ',' ),
			paged: paged,
		} ).then( function ( response ) {
			if ( seq !== pdfTable.seq || ! response || ! response.success ) {
				return;
			}
			pdfTable.paged = paged;
			pdfTable.total = response.data.total;
			if ( response.data.counts ) {
				Object.keys( response.data.counts ).forEach( function ( key ) {
					var count = document.querySelector( '.a11yfy-chip[data-status="' + key + '"] .a11yfy-chip__count' );
					if ( count ) {
						count.textContent = String( response.data.counts[ key ] );
					}
				} );
			}
			renderPdfRows( response.data.items, append );

			var shown = document.querySelectorAll( '#a11yfy-pdfs-table tbody tr' ).length;
			var empty = document.getElementById( 'a11yfy-pdfs-empty' );
			var more = document.getElementById( 'a11yfy-pdfs-more' );
			if ( empty ) {
				empty.hidden = shown > 0;
			}
			if ( more ) {
				more.hidden = shown >= pdfTable.total;
			}
		} ).finally( function () {
			if ( seq === pdfTable.seq ) {
				pdfTable.loading = false;
			}
		} );
	}

	document.addEventListener( 'DOMContentLoaded', function () {
		consumeFlash();

		var scanBtn = document.getElementById( 'a11yfy-scan-btn' );
		var progress = document.getElementById( 'a11yfy-scan-progress' );
		if ( scanBtn && progress ) {
			scanBtn.addEventListener( 'click', function () {
				// aria-disabled (not disabled): the focused button keeps focus.
				if ( isInert( scanBtn ) ) {
					return;
				}
				scanBtn.setAttribute( 'aria-disabled', 'true' );
				scanBtn.setAttribute( 'aria-describedby', progress.id );
				announce( a11yfyAdmin.i18n.scanStarted );
				runScan( progress, false ).finally( function () {
					scanBtn.removeAttribute( 'aria-disabled' );
				} );
			} );
		}

		var fixAll = document.getElementById( 'a11yfy-fix-all' );
		if ( fixAll ) {
			fixAll.addEventListener( 'click', function () {
				if ( isInert( fixAll ) ) {
					return;
				}
				setBusy( fixAll, true );
				post( 'a11yfy_fix_all', {} ).then( function ( response ) {
					if ( response && response.success ) {
						var queuedText = plural( response.data.queued, a11yfyAdmin.i18n.queuedOne, a11yfyAdmin.i18n.queued );
						// Done for this page view: stays inert, the label says why.
						fixAll.removeAttribute( 'aria-busy' );
						fixAll.removeAttribute( 'data-a11yfy-label' );
						fixAll.textContent = queuedText;
						announce( queuedText );
						refreshJobs();
						loadPdfs( false );
					} else {
						setBusy( fixAll, false );
						reportError( response && response.data && response.data.message );
					}
				} );
			} );
		}

		if ( document.getElementById( 'a11yfy-jobs' ) ) {
			pollJobs();
		}

		var filters = document.getElementById( 'a11yfy-filters' );
		if ( filters ) {
			filters.addEventListener( 'click', function ( event ) {
				var chip = event.target.closest ? event.target.closest( '.a11yfy-chip' ) : null;
				if ( ! chip ) {
					return;
				}
				chip.classList.toggle( 'is-active' );
				chip.setAttribute( 'aria-pressed', chip.classList.contains( 'is-active' ) ? 'true' : 'false' );
				loadPdfs( false );
			} );
			loadPdfs( false );
		}

		var more = document.getElementById( 'a11yfy-pdfs-more' );
		if ( more ) {
			more.addEventListener( 'click', function () {
				loadPdfs( true );
			} );
		}

		// Background auto-scan (default on, a11yfy_auto_scan filter): stale
		// PDFs are deep-scanned whenever an admin has the dashboard or the
		// Media Library open — and right after browser uploads finish.
		if ( a11yfyAdmin.autoScan ) {
			window.setTimeout( autoScan, 1500 );
			watchUploader( 3 );
		}

		var disableSp = document.getElementById( 'a11yfy-disable-sp-pdf' );
		if ( disableSp ) {
			disableSp.addEventListener( 'click', function () {
				if ( isInert( disableSp ) ) {
					return;
				}
				setBusy( disableSp, true );
				post( 'a11yfy_disable_pdf_optimization', {} ).then( function ( response ) {
					if ( response && response.success ) {
						disableSp.removeAttribute( 'aria-busy' );
						disableSp.removeAttribute( 'data-a11yfy-label' );
						disableSp.textContent = '✓ ' + a11yfyAdmin.i18n.spDisabled;
						announce( a11yfyAdmin.i18n.spDisabled );
					} else {
						setBusy( disableSp, false );
						reportError( response && response.data && response.data.message );
					}
				} ).catch( function () {
					setBusy( disableSp, false );
					reportError( a11yfyAdmin.i18n.error );
				} );
			} );
		}
	} );

	// ── Row actions (Dashboard table + Media list upload.php) — delegated
	//    listener, the rows are re-rendered by AJAX ───────────────────────────
	var ACTION_DONE = {
		a11yfy_remediate: 'remediateDone',
		a11yfy_restore: 'restoreDone',
		a11yfy_reapply: 'reapplyDone',
		a11yfy_recheck: '', // The server says what it found.
	};

	document.addEventListener( 'click', function ( event ) {
		var link = event.target.closest ? event.target.closest( '.a11yfy-remediate, .a11yfy-restore, .a11yfy-reapply, .a11yfy-recheck' ) : null;
		if ( ! link ) {
			return;
		}
		event.preventDefault();
		if ( isInert( link ) ) {
			return; // Already running.
		}
		var action = 'a11yfy_remediate';
		if ( link.classList.contains( 'a11yfy-restore' ) ) {
			action = 'a11yfy_restore';
		} else if ( link.classList.contains( 'a11yfy-reapply' ) ) {
			action = 'a11yfy_reapply';
		} else if ( link.classList.contains( 'a11yfy-recheck' ) ) {
			action = 'a11yfy_recheck';
		}
		// Digitally signed PDF: explicit confirmation before the signature is
		// invalidated by remediation.
		var confirmSigned = 'a11yfy_remediate' === action && '1' === link.getAttribute( 'data-signed' );
		if ( confirmSigned && ! window.confirm( a11yfyAdmin.i18n.signedConfirm ) ) {
			return;
		}
		var id = link.getAttribute( 'data-id' );
		var body = new FormData();
		body.append( 'action', action );
		body.append( 'nonce', link.getAttribute( 'data-nonce' ) );
		body.append( 'id', id );
		if ( confirmSigned ) {
			body.append( 'confirm_signed', '1' );
		}
		setBusy( link, true );
		var fail = function ( message ) {
			setBusy( link, false );
			reportError( message );
		};
		fetch( ( window.ajaxurl || '/wp-admin/admin-ajax.php' ), { method: 'POST', credentials: 'same-origin', body: body } )
			.then( function ( r ) { return r.json(); } )
			.then( function ( response ) {
				if ( ! response || ! response.success ) {
					fail( response && response.data && response.data.message );
					return;
				}
				var doneText = a11yfyAdmin.i18n[ ACTION_DONE[ action ] ] || response.data.message;
				if ( document.getElementById( 'a11yfy-pdfs-table' ) ) {
					// Dashboard: refresh in place — renderPdfRows keeps the
					// keyboard focus in the row, the live region reports.
					announce( doneText );
					loadPdfs( false );
					refreshJobs();
					return;
				}
				// Media list (server-rendered list table): reload, then announce
				// and return focus to the same file's title link.
				setFlash( doneText, '#post-' + parseInt( id, 10 ) + ' .column-title strong a' );
				window.location.reload();
			} )
			.catch( function () {
				fail( a11yfyAdmin.i18n.error );
			} );
	} );
} )();
