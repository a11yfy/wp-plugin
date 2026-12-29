/**
 * Per-document detail page orchestrator: live client-side re-analysis (engine
 * Web Worker) + pdf.js canvas preview (a11yfy-viewer bundle, main thread).
 *
 * The findings panel is the authoritative, accessible report; the preview is
 * a visual aid (canvas is aria-hidden). No PDF byte ever leaves the site.
 */
/* global a11yfyDoc, A11yfyViewer */
( function () {
	'use strict';

	if ( typeof a11yfyDoc === 'undefined' || typeof A11yfyViewer === 'undefined' ) {
		return;
	}

	// ── Generic helpers (same idioms as admin.js) ───────────────────────────

	function sprintf( template ) {
		var args = Array.prototype.slice.call( arguments, 1 );
		var i = 0;
		return template.replace( /%(\d+\$)?[ds]/g, function ( match, pos ) {
			var index = pos ? parseInt( pos, 10 ) - 1 : i++;
			return String( args[ index ] );
		} ).replace( /%%/g, '%' );
	}

	function post( action, fields ) {
		var body = new FormData();
		body.append( 'action', action );
		body.append( 'nonce', a11yfyDoc.nonce );
		Object.keys( fields || {} ).forEach( function ( key ) {
			body.append( key, fields[ key ] );
		} );
		// Non-JSON answers (fatal error page, expired session) and network
		// failures become { success: false } — never an unhandled rejection.
		return fetch( a11yfyDoc.ajaxUrl, { method: 'POST', credentials: 'same-origin', body: body } )
			.then( function ( response ) {
				return response.text().then( function ( text ) {
					try {
						var data = JSON.parse( text );
						return data && 'object' === typeof data ? data : { success: false, data: {} };
					} catch ( e ) {
						return { success: false, data: {} };
					}
				} );
			}, function () {
				return { success: false, data: {} };
			} );
	}

	// Shared helper (hash.js): SubtleCrypto with a pure-JS fallback for
	// insecure (plain-HTTP) admin origins where crypto.subtle is undefined.
	var sha256hex = window.a11yfyHash.sha256hex;

	// Which file the page inspects: the current (remediated) file, or the
	// pre-remediation backup streamed by the a11yfy_fetch_backup endpoint.
	var source = 'current';

	async function fetchBackup() {
		var response = await fetch(
			a11yfyDoc.ajaxUrl + '?' + new URLSearchParams( {
				action: 'a11yfy_fetch_backup',
				nonce: a11yfyDoc.nonce,
				id: a11yfyDoc.attachment.id,
			} ).toString(),
			{ credentials: 'same-origin', cache: 'no-store' }
		);
		if ( ! response.ok ) {
			throw new Error( 'backup fetch failed: ' + response.status );
		}
		return await response.arrayBuffer();
	}

	/** Direct same-origin fetch first, admin-ajax proxy as CORS fallback. */
	async function fetchPdf() {
		try {
			var response = await fetch( a11yfyDoc.attachment.url, { credentials: 'same-origin', cache: 'no-store' } );
			if ( response.ok ) {
				return await response.arrayBuffer();
			}
		} catch ( e ) {
			// Cross-origin/CDN — fall through to the proxy.
		}
		var proxied = await fetch(
			a11yfyDoc.ajaxUrl + '?' + new URLSearchParams( {
				action: 'a11yfy_fetch_pdf',
				nonce: a11yfyDoc.nonce,
				id: a11yfyDoc.attachment.id,
			} ).toString(),
			{ credentials: 'same-origin', cache: 'no-store' }
		);
		if ( ! proxied.ok ) {
			throw new Error( 'fetch failed: ' + proxied.status );
		}
		return await proxied.arrayBuffer();
	}

	var worker = null;
	var workerSeq = 0;
	var pendingJobs = {};

	var WORKER_TIMEOUT_MS = 180000;

	function resetWorker( reason ) {
		if ( worker ) {
			worker.terminate();
			worker = null;
		}
		Object.keys( pendingJobs ).forEach( function ( key ) {
			var entry = pendingJobs[ key ];
			delete pendingJobs[ key ];
			window.clearTimeout( entry.timer );
			entry.reject( new Error( reason ) );
		} );
	}

	function analyzeInWorker( buffer ) {
		if ( ! worker ) {
			worker = new Worker( a11yfyDoc.workerUrl );
			worker.onmessage = function ( event ) {
				var msg = event.data || {};
				var entry = pendingJobs[ msg.id ];
				if ( ! entry ) {
					return;
				}
				delete pendingJobs[ msg.id ];
				window.clearTimeout( entry.timer );
				if ( msg.error ) {
					entry.reject( new Error( msg.error ) );
				} else {
					entry.resolve( msg.report );
				}
			};
			// A crashed (OOM) or wedged worker must end in the error state,
			// not an eternal spinner.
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
		return new Promise( function ( resolve, reject ) {
			var id = ++workerSeq;
			var timer = window.setTimeout( function () {
				if ( pendingJobs[ id ] ) {
					resetWorker( 'worker_timeout' );
				}
			}, WORKER_TIMEOUT_MS );
			pendingJobs[ id ] = { resolve: resolve, reject: reject, timer: timer };
			try {
				worker.postMessage( { id: id, buffer: buffer }, [ buffer ] );
			} catch ( e ) {
				delete pendingJobs[ id ];
				window.clearTimeout( timer );
				reject( e );
			}
		} );
	}

	// ── Findings model ──────────────────────────────────────────────────────

	var SEVERITY_RANK = { critical: 0, major: 1, minor: 2 };

	function categoryOf( check ) {
		var map = a11yfyDoc.categoryMap || { groups: {}, ids: {} };
		return map.ids[ check.id ] || map.groups[ check.group ] || 'other';
	}

	/**
	 * @param {object} report Engine report.
	 * @return {{findings: object[], docLevel: object[], byPage: Object<number,number>,
	 *           boxesByPage: Object<number,object[]>, passed: number}}
	 */
	function buildModel( report ) {
		var findings = [];
		var docLevel = [];
		var byPage = {};
		var boxesByPage = {};
		var passed = 0;

		( report.checks || [] ).forEach( function ( check ) {
			if ( 'pass' === check.status ) {
				passed++;
			}
			if ( 'fail' !== check.status ) {
				return;
			}
			var entry = a11yfyDoc.catalog[ check.id ] || {};
			var severity = SEVERITY_RANK.hasOwnProperty( entry.severity_label ) ? entry.severity_label : 'major';
			var pages = [];
			check.items.forEach( function ( it ) {
				if ( ! it.page ) {
					return;
				}
				if ( pages.indexOf( it.page ) === -1 ) {
					pages.push( it.page );
				}
				byPage[ it.page ] = ( byPage[ it.page ] || 0 ) + 1;
				( it.rects || [] ).forEach( function ( rect ) {
					( boxesByPage[ it.page ] = boxesByPage[ it.page ] || [] ).push( {
						rect: rect,
						severity: severity,
						findingId: 'a11yfy-finding-' + check.id,
						title: entry.title || check.id,
					} );
				} );
			} );
			pages.sort( function ( a, b ) { return a - b; } );

			var finding = {
				id: check.id,
				category: categoryOf( check ),
				severity: severity,
				severityLabel: a11yfyDoc.severityLabels[ severity ] || severity,
				title: entry.title || check.id,
				description: entry.description || '',
				fix: entry.suggested_fix || '',
				count: Math.max( 1, check.count || 0 ),
				pages: pages,
				items: check.items,
			};
			( pages.length ? findings : docLevel ).push( finding );
		} );

		var bySeverity = function ( a, b ) {
			return ( SEVERITY_RANK[ a.severity ] - SEVERITY_RANK[ b.severity ] ) || ( b.count - a.count );
		};
		findings.sort( bySeverity );
		docLevel.sort( bySeverity );

		return { findings: findings, docLevel: docLevel, byPage: byPage, boxesByPage: boxesByPage, passed: passed };
	}

	// ── Findings rendering ──────────────────────────────────────────────────

	function el( tag, className, text ) {
		var node = document.createElement( tag );
		if ( className ) {
			node.className = className;
		}
		if ( undefined !== text ) {
			node.textContent = text;
		}
		return node;
	}

	// Singular/plural pair (fooOne / foo): the one-form is used for exactly 1.
	function plural( count, one, other ) {
		return 1 === count ? sprintf( one, count ) : sprintf( other, count );
	}

	// Smooth scrolling only when the user did not ask for reduced motion.
	function scrollBehavior() {
		return window.matchMedia && window.matchMedia( '(prefers-reduced-motion: reduce)' ).matches ? 'auto' : 'smooth';
	}

	var liveTimer = null;

	/**
	 * Announce a status change through the page's ONE polite live region
	 * (#a11yfy-live, server-rendered at page load — a region created at the
	 * moment of the message is often not announced).
	 */
	function announce( message ) {
		var region = document.getElementById( 'a11yfy-live' );
		if ( ! region || ! message ) {
			return;
		}
		// Clear first so an identical repeated message is read again.
		region.textContent = '';
		window.clearTimeout( liveTimer );
		liveTimer = window.setTimeout( function () {
			region.textContent = message;
		}, 100 );
	}

	function isInert( btn ) {
		return 'true' === btn.getAttribute( 'aria-disabled' );
	}

	function renderFinding( finding ) {
		var div = el( 'div', 'a11yfy-issue a11yfy-issue--' + finding.severity );
		div.id = 'a11yfy-finding-' + finding.id;

		var head = el( 'p', 'a11yfy-issue__head' );
		head.appendChild( el( 'span', 'a11yfy-issue__sev', finding.severityLabel ) );
		head.appendChild( el( 'strong', '', ' ' + finding.title + ' ' ) );
		head.appendChild( el( 'span', 'a11yfy-issue__count', sprintf( a11yfyDoc.i18n.issueCount, finding.count ) ) );
		div.appendChild( head );

		if ( finding.description ) {
			div.appendChild( el( 'p', 'a11yfy-issue__desc', finding.description ) );
		}
		if ( finding.fix ) {
			div.appendChild( el( 'p', 'a11yfy-issue__fix', '💡 ' + finding.fix ) );
		}

		if ( finding.pages.length ) {
			var pages = el( 'p', 'a11yfy-issue__pages' );
			finding.pages.forEach( function ( page ) {
				var chip = el( 'button', 'a11yfy-page-chip', sprintf( a11yfyDoc.i18n.pageChip, page ) );
				chip.type = 'button';
				chip.setAttribute( 'aria-label', sprintf( a11yfyDoc.i18n.goToPage, page ) );
				chip.addEventListener( 'click', function () {
					goToPage( page );
				} );
				pages.appendChild( chip );
			} );
			div.appendChild( pages );
		}

		// Raw engine item details — the professional/technical layer, collapsed.
		if ( finding.items.length ) {
			var details = el( 'details', 'a11yfy-issue__tech' );
			var summary = el( 'summary', '', a11yfyDoc.i18n.techDetails + ' (' + finding.id + ')' );
			details.appendChild( summary );
			var list = el( 'ul' );
			finding.items.forEach( function ( it ) {
				var li = el( 'li', '', ( it.page ? sprintf( a11yfyDoc.i18n.pageChip, it.page ) + ': ' : '' ) + it.detail );
				list.appendChild( li );
			} );
			details.appendChild( list );
			div.appendChild( details );
		}

		return div;
	}

	function renderModel( report, model ) {
		var summary = document.getElementById( 'a11yfy-doc-summary' );
		summary.textContent = '';
		var scoreLine = el( 'p', 'a11yfy-doc__score' );
		var badge = el( 'span', 'a11yfy-badge a11yfy-doc__risk--' + report.risk, a11yfyDoc.i18n.riskLabels[ report.risk ] || report.risk );
		scoreLine.appendChild( badge );
		scoreLine.appendChild( document.createTextNode( ' ' + sprintf( a11yfyDoc.i18n.score, report.score ) ) );
		summary.appendChild( scoreLine );
		var total = model.findings.length + model.docLevel.length;
		summary.appendChild( el( 'p', 'a11yfy-details__summary', total
			? ( 1 === total
				? sprintf( a11yfyDoc.i18n.summaryOne, model.passed )
				: sprintf( a11yfyDoc.i18n.summary, total, model.passed ) )
			: a11yfyDoc.i18n.noIssues ) );

		// Tag-coverage headline: the single most telling number of the report.
		if ( report.coverage && report.coverage.totalChars > 0 && report.coverage.untaggedChars > 0 ) {
			var pct = Math.min( 100, Math.round( ( report.coverage.untaggedChars / report.coverage.totalChars ) * 100 ) );
			summary.appendChild( el( 'p', 'a11yfy-doc__coverage', sprintf( a11yfyDoc.i18n.coverage, pct ) ) );
		}

		var docLevelBox = document.getElementById( 'a11yfy-doc-doclevel' );
		docLevelBox.textContent = '';
		if ( model.docLevel.length ) {
			var section = el( 'section', 'a11yfy-doc__category' );
			section.appendChild( el( 'h2', 'a11yfy-doc__category-title', a11yfyDoc.i18n.docLevel + ' (' + model.docLevel.length + ')' ) );
			model.docLevel.forEach( function ( finding ) {
				section.appendChild( renderFinding( finding ) );
			} );
			docLevelBox.appendChild( section );
		}

		var findingsBox = document.getElementById( 'a11yfy-doc-findings' );
		findingsBox.textContent = '';
		Object.keys( a11yfyDoc.categories ).forEach( function ( slug ) {
			var inCategory = model.findings.filter( function ( f ) { return f.category === slug; } );
			if ( ! inCategory.length ) {
				return;
			}
			var section = el( 'section', 'a11yfy-doc__category' );
			section.appendChild( el( 'h2', 'a11yfy-doc__category-title', a11yfyDoc.categories[ slug ] + ' (' + inCategory.length + ')' ) );
			inCategory.forEach( function ( finding ) {
				section.appendChild( renderFinding( finding ) );
			} );
			findingsBox.appendChild( section );
		} );

		var pageCount = document.getElementById( 'a11yfy-doc-pagecount' );
		if ( pageCount && report.pages ) {
			pageCount.textContent = plural( report.pages, a11yfyDoc.i18n.pagesOne, a11yfyDoc.i18n.pages );
		}
	}

	// ── Viewer ──────────────────────────────────────────────────────────────

	var view = {
		pdf: null,
		page: 1,
		zoom: 1,
		renderTask: null,
		byPage: {},
		boxesByPage: {},
	};

	/**
	 * Draw the finding boxes for the current page. cssViewport is the pdf.js
	 * viewport in CSS pixels (no devicePixelRatio) — user-space rects map to
	 * screen with convertToViewportRectangle. The boxes are aria-hidden visual
	 * aids; clicking one jumps to its finding card in the accessible list.
	 */
	function renderOverlay( cssViewport ) {
		var overlay = document.getElementById( 'a11yfy-doc-overlay' );
		overlay.textContent = '';
		overlay.style.width = Math.floor( cssViewport.width ) + 'px';
		overlay.style.height = Math.floor( cssViewport.height ) + 'px';
		( view.boxesByPage[ view.page ] || [] ).forEach( function ( box ) {
			var v = cssViewport.convertToViewportRectangle( box.rect );
			var left = Math.min( v[ 0 ], v[ 2 ] );
			var top = Math.min( v[ 1 ], v[ 3 ] );
			var node = el( 'div', 'a11yfy-doc__box a11yfy-doc__box--' + box.severity );
			node.style.left = left + 'px';
			node.style.top = top + 'px';
			node.style.width = Math.max( 4, Math.abs( v[ 2 ] - v[ 0 ] ) ) + 'px';
			node.style.height = Math.max( 4, Math.abs( v[ 3 ] - v[ 1 ] ) ) + 'px';
			node.title = box.title;
			node.addEventListener( 'click', function () {
				var card = document.getElementById( box.findingId );
				if ( ! card ) {
					return;
				}
				card.scrollIntoView( { behavior: scrollBehavior(), block: 'center' } );
				card.classList.remove( 'is-flash' );
				void card.offsetWidth; // restart the CSS animation
				card.classList.add( 'is-flash' );
				// Drop the highlight afterwards (under reduced motion it is a
				// static outline, not a fading animation).
				window.setTimeout( function () {
					card.classList.remove( 'is-flash' );
				}, 2400 );
			} );
			overlay.appendChild( node );
		} );
	}

	function updateToolbar() {
		var info = document.getElementById( 'a11yfy-doc-pageinfo' );
		if ( view.pdf ) {
			info.textContent = sprintf( a11yfyDoc.i18n.pageInfo, view.page, view.pdf.numPages );
		}
		// aria-disabled, not disabled: pressing "Next" onto the last page must
		// not throw keyboard focus to <body> when the button turns inert.
		document.getElementById( 'a11yfy-doc-prev' ).setAttribute( 'aria-disabled', view.page <= 1 ? 'true' : 'false' );
		document.getElementById( 'a11yfy-doc-next' ).setAttribute( 'aria-disabled', ! view.pdf || view.page >= view.pdf.numPages ? 'true' : 'false' );
		var findingsEl = document.getElementById( 'a11yfy-doc-pagefindings' );
		var n = view.byPage[ view.page ] || 0;
		findingsEl.textContent = n ? plural( n, a11yfyDoc.i18n.pageFindingsOne, a11yfyDoc.i18n.pageFindings ) : '';
	}

	async function renderPage() {
		if ( ! view.pdf ) {
			return;
		}
		var canvas = document.getElementById( 'a11yfy-doc-canvas' );
		var wrap = document.getElementById( 'a11yfy-doc-canvas-wrap' );
		try {
			var page = await view.pdf.getPage( view.page );
			var base = page.getViewport( { scale: 1 } );
			var fit = Math.max( 0.1, ( wrap.clientWidth - 26 ) / base.width );
			var scale = fit * view.zoom;
			// Render at device-pixel resolution for crisp text.
			var dpr = window.devicePixelRatio || 1;
			var viewport = page.getViewport( { scale: scale * dpr } );
			var cssViewport = page.getViewport( { scale: scale } );
			canvas.width = Math.floor( viewport.width );
			canvas.height = Math.floor( viewport.height );
			canvas.style.width = Math.floor( viewport.width / dpr ) + 'px';
			canvas.style.height = Math.floor( viewport.height / dpr ) + 'px';
			if ( view.renderTask ) {
				view.renderTask.cancel();
				// The cancelled task's promise rejects — swallow it, nobody awaits it.
				view.renderTask.promise.catch( function () {} );
			}
			view.renderTask = page.render( { canvasContext: canvas.getContext( '2d' ), viewport: viewport } );
			await view.renderTask.promise;
			view.renderTask = null;
			renderOverlay( cssViewport );
		} catch ( err ) {
			if ( err && 'RenderingCancelledException' === err.name ) {
				return; // A newer render superseded this one.
			}
			throw err;
		}
		updateToolbar();
	}

	function goToPage( page ) {
		if ( ! view.pdf ) {
			return;
		}
		view.page = Math.min( Math.max( 1, page ), view.pdf.numPages );
		updateToolbar();
		renderPage().catch( function () {} );
		document.getElementById( 'a11yfy-doc-canvas-wrap' ).scrollIntoView( { behavior: scrollBehavior(), block: 'nearest' } );
		// Only explicit user navigation lands here (buttons, arrow keys, page
		// chips) — announce the new page once; the toolbar text itself is not
		// a live region (it would chatter on every re-render).
		var n = view.byPage[ view.page ] || 0;
		announce(
			sprintf( a11yfyDoc.i18n.pageInfo, view.page, view.pdf.numPages )
			+ ( n ? '. ' + plural( n, a11yfyDoc.i18n.pageFindingsOne, a11yfyDoc.i18n.pageFindings ) : '' )
		);
	}

	async function loadPreview( buffer ) {
		try {
			// Switching current ↔ original loads a second document: free the
			// previous one (its pdf.js worker-side copy, fonts and page caches
			// would otherwise live until the tab closes).
			if ( view.renderTask ) {
				view.renderTask.cancel();
				view.renderTask.promise.catch( function () {} );
				view.renderTask = null;
			}
			if ( view.pdf && 'function' === typeof view.pdf.destroy ) {
				var previous = view.pdf;
				view.pdf = null;
				previous.destroy().catch( function () {} );
			}
			view.pdf = await A11yfyViewer.load( new Uint8Array( buffer ) );
			view.page = 1;
			await renderPage();
			updateToolbar();
		} catch ( err ) {
			var note = document.querySelector( '.a11yfy-doc__viewer-note' );
			if ( note ) {
				note.textContent = a11yfyDoc.i18n.previewFailed;
			}
			window.console && console.warn( 'a11yfy preview failed', err );
		}
	}

	// ── Scan flow ───────────────────────────────────────────────────────────

	/**
	 * Unsendable document (password/XFA/portfolio): the free scan already
	 * knows — disable the Fix button with the reason before any server
	 * round-trip could be attempted. Re-enables after a fixed re-upload.
	 *
	 * Precedence (2026-07-23): an already-accessible document comes FIRST —
	 * it gets no fix affordance and no blocker notice at all. A digitally
	 * signed (non-compliant) document keeps an ACTIVE Fix button; the click
	 * asks for confirmation instead (the signature becomes invalid).
	 */
	/**
	 * Credit estimate next to the Fix button — the same formula as the web
	 * app's estimateCreditRange(): born-digital + tagged → from the technical
	 * to the full rate, everything else the full rate. The binding quote is computed server-side at
	 * diagnostic time; this is orientation only.
	 */
	function toggleEstimate( report, visible ) {
		var node = document.getElementById( 'a11yfy-doc-estimate' );
		if ( ! node ) {
			return;
		}
		var pages = report.pages || 0;
		if ( ! visible || ! pages ) {
			node.hidden = true;
			return;
		}
		var rates = a11yfyDoc.creditRates || { min: 1, max: 1 };
		var max = pages * rates.max;
		var min = ( ! report.scannedLikely && report.tagged ) ? pages * rates.min : max;
		node.textContent = min === max
			? plural( max, a11yfyDoc.i18n.estimateSingle, a11yfyDoc.i18n.estimateOne )
			: sprintf( a11yfyDoc.i18n.estimateRange, min, max );
		node.hidden = false;
	}

	function applyBlockers( report ) {
		var fixBtn = document.getElementById( 'a11yfy-doc-fix' );
		var notice = document.getElementById( 'a11yfy-doc-blocked' );

		// Mirror of the server-side `compliant` gate in save_scan(): full
		// score + tagged + no errored (= not actually run) checks.
		var hasError = ( report.checks || [] ).some( function ( c ) {
			return c && 'error' === c.status;
		} );
		var isCompliant = 100 === report.score && !! report.tagged && ! hasError;

		var code = [ 'encrypted', 'signed', 'xfa', 'portfolio' ].filter( function ( c ) {
			return !! report[ c ];
		} )[ 0 ];

		if ( isCompliant ) {
			if ( notice ) {
				notice.hidden = true;
			}
			if ( fixBtn ) {
				fixBtn.hidden = true;
			}
			toggleEstimate( report, false );
			return;
		}

		if ( ! code ) {
			if ( notice ) {
				notice.hidden = true;
			}
			if ( fixBtn ) {
				fixBtn.hidden = false;
				fixBtn.removeAttribute( 'data-signed' );
				fixBtn.removeAttribute( 'aria-describedby' );
				if ( fixBtn.hasAttribute( 'data-a11yfy-blocked' ) ) {
					fixBtn.removeAttribute( 'data-a11yfy-blocked' );
					fixBtn.removeAttribute( 'aria-disabled' );
				}
			}
			toggleEstimate( report, true );
			return;
		}

		var msg = ( a11yfyDoc.blockedMessages && a11yfyDoc.blockedMessages[ code ] ) || code;
		if ( fixBtn ) {
			fixBtn.hidden = false;
			// The reason is the visible notice below the actions, linked as
			// the button's description (a title tooltip alone is not
			// perceivable for keyboard / most screen-reader users).
			fixBtn.setAttribute( 'aria-describedby', 'a11yfy-doc-blocked' );
			if ( 'signed' === code ) {
				// Stays clickable — the click handler asks for confirmation.
				fixBtn.removeAttribute( 'aria-disabled' );
				fixBtn.setAttribute( 'data-signed', '1' );
				fixBtn.removeAttribute( 'data-a11yfy-blocked' );
			} else {
				// Inert but focusable (aria-disabled, not disabled).
				fixBtn.setAttribute( 'aria-disabled', 'true' );
				fixBtn.setAttribute( 'data-a11yfy-blocked', code );
			}
		}
		if ( notice ) {
			notice.textContent = '⚠ ' + msg;
			notice.hidden = false;
		}
		// Signed keeps the active Fix button → the estimate stays relevant;
		// password/XFA/portfolio cannot be sent at all → hide it.
		toggleEstimate( report, 'signed' === code );
	}

	var running = false;

	async function run() {
		if ( running ) {
			return;
		}
		running = true;
		var progress = document.getElementById( 'a11yfy-doc-progress' );
		var rescan = document.getElementById( 'a11yfy-doc-rescan' );
		// Disable everything that would race the run (incl. the source toggle
		// — a mid-run switch would render mismatched findings and preview).
		var lockButtons = [ rescan,
			document.getElementById( 'a11yfy-doc-src-current' ),
			document.getElementById( 'a11yfy-doc-src-original' ) ].filter( Boolean );
		progress.textContent = a11yfyDoc.i18n.loading;
		announce( a11yfyDoc.i18n.loading );
		// aria-disabled, not disabled: the Re-run button the user just
		// pressed keeps keyboard focus; run()/setSource() ignore clicks
		// while `running` is set.
		lockButtons.forEach( function ( b ) {
			b.setAttribute( 'aria-disabled', 'true' );
		} );

		try {
			var bytes = 'original' === source ? await fetchBackup() : await fetchPdf();
			// Preview gets its own copy — the analysis buffer is transferred to
			// the worker (detached), and pdf.js also takes ownership of its copy.
			loadPreview( bytes.slice( 0 ) );

			var hash = await sha256hex( bytes );
			var report = await analyzeInWorker( bytes );
			report.fileHash = hash;

			var model = buildModel( report );
			view.byPage = model.byPage;
			view.boxesByPage = model.boxesByPage;
			renderModel( report, model );
			if ( 'current' === source ) {
				applyBlockers( report );
			}
			renderPage().catch( function () {} ); // refresh the overlay with the new boxes
			updateToolbar();
			progress.textContent = 'original' === source ? a11yfyDoc.i18n.originalNote : '';
			var found = model.findings.length + model.docLevel.length;
			announce(
				( found
					? plural( found, a11yfyDoc.i18n.analysisDoneOne, a11yfyDoc.i18n.analysisDone )
					: a11yfyDoc.i18n.analysisDoneNone )
				+ ( 'original' === source ? ' ' + a11yfyDoc.i18n.originalNote : '' )
			);

			// Keep the stored verdict fresh (same contract as the dashboard
			// batch scan); non-fatal if the server rejects it. The backup's
			// verdict is never saved — it would not match the file on disk.
			if ( 'current' === source ) {
				post( 'a11yfy_save_scan', {
					id: a11yfyDoc.attachment.id,
					report: JSON.stringify( report ),
				} ).then( function ( saved ) {
					// The stored verdict changed — refresh the server-rendered
					// header badge so it matches the fresh analysis.
					var badge = document.getElementById( 'a11yfy-doc-badge' );
					if ( badge && saved && saved.success && saved.data && saved.data.badge ) {
						badge.innerHTML = saved.data.badge;
					}
				} ).catch( function () {} );
			}
		} catch ( err ) {
			progress.textContent = a11yfyDoc.i18n.analyzeFailed;
			announce( a11yfyDoc.i18n.analyzeFailed );
			window.console && console.warn( 'a11yfy analyze failed', err );
		} finally {
			lockButtons.forEach( function ( b ) {
				b.removeAttribute( 'aria-disabled' );
			} );
			running = false;
		}
	}

	// ── Wiring ──────────────────────────────────────────────────────────────

	document.addEventListener( 'DOMContentLoaded', function () {
		document.getElementById( 'a11yfy-doc-prev' ).addEventListener( 'click', function () {
			if ( ! isInert( this ) ) {
				goToPage( view.page - 1 );
			}
		} );
		document.getElementById( 'a11yfy-doc-next' ).addEventListener( 'click', function () {
			if ( ! isInert( this ) ) {
				goToPage( view.page + 1 );
			}
		} );
		document.getElementById( 'a11yfy-doc-zoomin' ).addEventListener( 'click', function () {
			view.zoom = Math.min( 4, view.zoom * 1.25 );
			renderPage().catch( function () {} );
		} );
		document.getElementById( 'a11yfy-doc-zoomout' ).addEventListener( 'click', function () {
			view.zoom = Math.max( 0.5, view.zoom / 1.25 );
			renderPage().catch( function () {} );
		} );
		document.getElementById( 'a11yfy-doc-canvas-wrap' ).addEventListener( 'keydown', function ( event ) {
			if ( 'ArrowLeft' === event.key ) {
				event.preventDefault();
				goToPage( view.page - 1 );
			} else if ( 'ArrowRight' === event.key ) {
				event.preventDefault();
				goToPage( view.page + 1 );
			}
		} );

		var resizeTimer = null;
		window.addEventListener( 'resize', function () {
			window.clearTimeout( resizeTimer );
			resizeTimer = window.setTimeout( function () {
				renderPage().catch( function () {} );
			}, 200 );
		} );

		document.getElementById( 'a11yfy-doc-rescan' ).addEventListener( 'click', run );

		// Remediated file: toggle between the current file and the backup.
		var srcCurrent = document.getElementById( 'a11yfy-doc-src-current' );
		var srcOriginal = document.getElementById( 'a11yfy-doc-src-original' );
		function setSource( next ) {
			if ( running || next === source ) {
				return;
			}
			source = next;
			[ [ srcCurrent, 'current' ], [ srcOriginal, 'original' ] ].forEach( function ( pair ) {
				pair[ 0 ].classList.toggle( 'is-active', source === pair[ 1 ] );
				pair[ 0 ].setAttribute( 'aria-pressed', source === pair[ 1 ] ? 'true' : 'false' );
			} );
			run();
		}
		if ( srcCurrent && srcOriginal ) {
			srcCurrent.addEventListener( 'click', function () { setSource( 'current' ); } );
			srcOriginal.addEventListener( 'click', function () { setSource( 'original' ); } );
		}

		var printBtn = document.getElementById( 'a11yfy-doc-print' );
		printBtn.addEventListener( 'click', function () {
			// Expand the technical sections so the printed report is complete.
			Array.prototype.forEach.call( document.querySelectorAll( '.a11yfy-issue__tech' ), function ( d ) {
				d.open = true;
			} );
			window.print();
		} );

		var recheckBtn = document.getElementById( 'a11yfy-doc-recheck' );
		if ( recheckBtn ) {
			recheckBtn.addEventListener( 'click', function () {
				if ( isInert( recheckBtn ) ) {
					return;
				}
				var label = recheckBtn.textContent;
				recheckBtn.setAttribute( 'aria-disabled', 'true' );
				recheckBtn.setAttribute( 'aria-busy', 'true' );
				recheckBtn.textContent = a11yfyDoc.i18n.working;
				var show = function ( message ) {
					recheckBtn.textContent = label;
					recheckBtn.removeAttribute( 'aria-disabled' );
					recheckBtn.removeAttribute( 'aria-busy' );
					var notice = document.getElementById( 'a11yfy-doc-blocked' );
					if ( notice ) {
						notice.textContent = message;
						notice.hidden = false;
					}
					announce( message );
				};
				post( 'a11yfy_recheck', { id: a11yfyDoc.attachment.id } ).then( function ( response ) {
					show( ( response && response.data && response.data.message ) || a11yfyDoc.i18n.error );
					if ( response && response.success && 'done' === response.data.state ) {
						// The stored file was replaced: show the new one.
						window.setTimeout( function () { window.location.reload(); }, 1500 );
					}
				} ).catch( function () {
					show( a11yfyDoc.i18n.error );
				} );
			} );
		}

		var fixBtn = document.getElementById( 'a11yfy-doc-fix' );
		if ( fixBtn ) {
			var showFixError = function ( message ) {
				message = message || a11yfyDoc.i18n.error;
				var notice = document.getElementById( 'a11yfy-doc-blocked' );
				if ( notice ) {
					notice.textContent = '⚠ ' + message;
					notice.hidden = false;
				}
				announce( message );
			};
			var resetFix = function () {
				fixBtn.textContent = a11yfyDoc.i18n.fixLabel;
				fixBtn.removeAttribute( 'aria-disabled' );
				fixBtn.removeAttribute( 'aria-busy' );
			};
			fixBtn.addEventListener( 'click', function () {
				// Blocked (password/XFA/portfolio), running or already queued.
				if ( isInert( fixBtn ) ) {
					return;
				}
				// Digitally signed PDF: explicit confirmation before the
				// signature is invalidated by remediation.
				var confirmSigned = '1' === fixBtn.getAttribute( 'data-signed' );
				if ( confirmSigned && ! window.confirm( a11yfyDoc.i18n.signedConfirm ) ) {
					return;
				}
				var fields = { id: fixBtn.getAttribute( 'data-id' ) };
				if ( confirmSigned ) {
					fields.confirm_signed = '1';
				}
				// Busy: inert + aria-busy + text change (focus stays on the button).
				fixBtn.setAttribute( 'aria-disabled', 'true' );
				fixBtn.setAttribute( 'aria-busy', 'true' );
				fixBtn.textContent = a11yfyDoc.i18n.working;
				post( 'a11yfy_remediate', fields ).then( function ( response ) {
					if ( response && response.success ) {
						// Queued: stays inert for this page view, the label says why.
						fixBtn.removeAttribute( 'aria-busy' );
						fixBtn.textContent = '✓ ' + a11yfyDoc.i18n.queued;
						announce( a11yfyDoc.i18n.queued );
					} else {
						resetFix();
						showFixError( response && response.data && response.data.message );
					}
				} ).catch( function () {
					resetFix();
					showFixError( a11yfyDoc.i18n.error );
				} );
			} );
		}

		run();
	} );
} )();
