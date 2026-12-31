=== a11yfy – PDF Accessibility Checker & Fixer ===
Contributors: a11yfy
Tags: accessibility, pdf, ada, eaa, wcag
Requires at least: 6.2
Tested up to: 7.2
Requires PHP: 7.4
Stable tag: 1.4.0
License: GPLv2 or later
License URI: https://www.gnu.org/licenses/gpl-2.0.html

Free PDF accessibility scanner and checker for your Media Library. Fix failing PDFs for ADA Title II, Section 508, WCAG and EAA work.

== Description ==

Find out which PDFs on your WordPress site a screen reader can't read properly, and fix the ones that matter.

The plugin lists every PDF in your Media Library and checks each one for free. For every file you get a risk rating and a list of problems in plain language: no tags, no document title, no language, images without alt text, headings out of order. You can then fix the files yourself, or send them to the a11yfy service and get an accessible version back at the same URL.

See the plugin in action (58 seconds):

https://youtu.be/wNWWeTRLY3c

= The free PDF accessibility scanner =

The scanner runs in your browser and checks 42 machine-verifiable checkpoints of the Matterhorn Protocol, the test list for PDF/UA-1. Your files never leave your site during the scan. It needs no account and sends no telemetry.

= Make a PDF accessible with one click (optional, paid) =

Connect an a11yfy account and choose the PDFs you want fixed. The service adds the tags, reading order, PDF alt text and metadata, and the page looks the same as before. Scanned PDFs work too: they go through OCR (text recognition) and are rebuilt with an invisible text layer.

* The fixed file takes over the original URL, so existing links keep working. The original is kept as a backup and you can restore it with one click.
* You see how many pages a file will use before you confirm, and you can set a monthly page limit.
* Each fixed file is checked with veraPDF. Files that pass come with a certificate and a public link where anyone can verify it.
* If an image optimizer or a new upload overwrites a fixed file, the plugin notices and lets you put the accessible version back at no extra cost.

You choose how it works. In manual mode you pick the files. In automatic mode every new upload is fixed. In on-demand mode a visitor who opens a PDF that isn't accessible yet can ask for an accessible version and gets an email when it's ready, so you only pay for documents people need. On-demand mode is not enough on its own for ADA Title II; see the next section.

= ADA Title II: cities, counties, schools and public universities =

The Department of Justice rule under ADA Title II asks state and local government websites to meet WCAG 2.1 Level AA, and it covers PDFs. The date is April 26, 2027 for a population of 50,000 or more, and April 26, 2028 for smaller governments and all special districts.

Start with the forms people use today, then the documents you post from now on, such as agendas and minutes. Many older files are exempt if nobody needs them to use a service. The PDFs the rule covers have to be accessible as posted, so offering a copy on request does not replace fixing them. Use automatic mode for new uploads, and keep on-demand mode for the exempt older files. We explain the details for [local government WordPress sites](https://a11yfy.com/en/pdf-accessibility-local-government).

= Section 508, HHS Section 504 and the European Accessibility Act =

Federal agencies and their suppliers follow Section 508. Hospitals, clinics and nonprofits that receive HHS funding have their own WCAG 2.1 AA dates: May 11, 2027 with 15 or more employees, May 10, 2028 below that. In the EU, the European Accessibility Act (EAA) has applied since June 28, 2025. For your PDFs the work is much the same under all of them.

= What a scan can't tell you =

The free scan is a technical pre-check. It can't certify PDF/UA-1, ADA or EAA compliance, and neither can any other automatic tool, because some questions need a person: does the alt text describe the picture, do the table headers make sense. The a11yfy service also checks fonts and validates the finished file, but those questions stay with you.

== External Services ==

This plugin connects to the **a11yfy API** (https://a11yfy.com) — but *only* when you connect an API key and request remediation or balance information. The free scan never contacts any external service.

What is sent and when:

* **When you remediate a PDF** (manually, via bulk action, through the automatic mode you enabled, or when a visitor requests an accessible version in the on-demand mode you enabled): the PDF file itself, its file name, and your API key are sent to `https://a11yfy.com/v1/jobs`. The PDF is stored and processed in the EU or in the US, depending on the data region of your a11yfy organization. A requester's email address is stored only on your site and is never sent to the a11yfy API.
* **Balance / job status checks**: your API key is sent with each request; no document content.
* **When you press "Send diagnostics"** on the settings page: your WordPress, PHP and plugin versions, the plugin settings, the state of the background queue, and the job IDs and error codes of recent failed fixes. No file names, documents or email addresses. The page shows the full report before you send it.

The plugin never sends analytics, usage statistics, or any data about your site visitors. Data processing terms: https://a11yfy.com/privacy — Terms of service: https://a11yfy.com/terms

== Frequently Asked Questions ==

= How does the "On demand" mode work? =

When a visitor clicks a link to a PDF that has not passed the accessibility pre-check, an accessible dialog appears. The visitor can open the document as it is, or request an accessible version by entering their email address. The plugin remediates the document once — no matter how many visitors ask for it — and emails everyone who requested it as soon as the accessible version is available. From then on, every visitor gets the accessible file at the same link, with no dialog. The email address is used solely for this one notification, is never sent to the a11yfy API, and is deleted automatically after 30 days. The dialog texts, the notification email and the button style can be customized under a11yfy → Settings.

= Is "On demand" mode enough for ADA Title II? =

Not on its own. State and local governments, public schools and public universities must make covered PDFs accessible as posted, not only on request. On-demand mode fits older documents that are exempt from the rule, because people can still ask for an accessible copy of those. For everything else, use automatic mode for new uploads and fix the existing forms and documents people use today. This is general information, not legal advice.

= Will this plugin make my website ADA compliant? =

No plugin can promise that. a11yfy works on PDFs only, and it checks what a machine can check. A file that passes the veraPDF check is good evidence that you did the work, but your pages, videos and other content need their own review.

= Do I have to fix every PDF in my Media Library? =

Under ADA Title II, usually not. Files posted before your compliance date are often exempt, unless people still use them to apply for or take part in a service. Anything you post after that date is generally covered. The Department of Justice explains the exceptions at https://www.ada.gov/resources/web-rule-first-steps/. Other laws have their own rules, so ask your legal counsel if you're unsure.

= Is the scan really free? =

Yes. It runs in your browser using open-source libraries. It does not use the a11yfy API and works without an account.

= Where are my PDFs processed? =

The free scan runs in your browser and doesn't upload your files. If you send a PDF to the a11yfy service, it is stored and processed in the data region of your a11yfy organization, the EU or the US. You choose the region when you create the organization and can change it later for new documents. Uploaded files are deleted after 7 days and fixed files after 30.

= How much does remediation cost? =

Checking your PDFs is free. Fixing them is priced per page, from $0.25 / €0.25 depending on the plan. New accounts get 30 free pages, no card needed. Current pricing: https://a11yfy.com/pricing

= My PDFs are scans — can they be fixed? =

Yes. Scanned, image-only PDFs are OCR-processed and rebuilt with a full tag structure, including an invisible, screen-reader-readable text layer.

= Will the fixed PDF look different? =

No. Remediation preserves the visual appearance; it adds the accessibility structure (tags, reading order, alternative texts, metadata) underneath.

= Which PDFs cannot be remediated? =

Password-protected, XFA-form and portfolio PDFs are detected up front, clearly labelled, and never sent to the service. Digitally signed PDFs are detected too: remediation rewrites the file and would invalidate the signature, so the fix only starts after you explicitly confirm it on the document.

= My security plugin reported that a PDF file changed. =

That is the point of remediation: the accessible version replaces the original file (same URL). The original is kept in a protected backup folder and can be restored with one click from the Media Library.

= What happens when I delete the plugin? =

Remediated PDFs are your content and stay by default. In Settings you can choose to restore the original files on deletion instead. All plugin data (tables, options, scan results) is removed either way.

= Does it work with offloaded media (S3/CDN)? =

Partially. Scanning works through a local proxy; in-place replacement automatically falls back to conservative mode for non-local files. Full offload support is planned.

= In conservative mode, are all links to the PDF swapped? =

Conservative mode swaps links in post and page content (`the_content`) and wherever WordPress resolves the attachment URL (`wp_get_attachment_url`). Links hard-coded elsewhere — page-builder modules (Elementor, Divi, …), widgets, navigation menus, or theme templates — may keep pointing to the original file and should be checked manually. The default in-place mode does not have this limitation: the accessible file replaces the original at the same URL.

== Source Code ==

The bundled analysis engine is built from human-readable source with esbuild. Unminified source: the `js/` directory of the public plugin repository at https://github.com/a11yfy/wp-plugin — the bundled libraries are pdf.js (Apache-2.0, https://github.com/mozilla/pdf.js), pdf-lib (MIT, https://github.com/Hopding/pdf-lib), smalot/pdfparser (LGPL-3.0, https://github.com/smalot/pdfparser), Action Scheduler (GPL-3.0, https://github.com/woocommerce/action-scheduler).

== Screenshots ==

1. Dashboard: every PDF in your Media Library with its accessibility status — your page balance, filter chips, one-click Fix and "Fix all".
2. Plain-language issue details with a live page preview — findings are highlighted right on the page, and each failed checkpoint explains what the remediation will do about it.
3. After remediation: the issues found before are shown crossed out with a "Fixed" chip — verified by re-running the free scan.
4. Accessibility column in the Media Library list view, with row actions.
5. One-question onboarding: automatic or manual remediation, with an optional monthly page limit (0 = no limit).

== Changelog ==

= 1.4.0 =
* A failed fix now says what went wrong and what to do next, and shows a reference number for support.
* New "Check status again" button: asks the a11yfy service about a file right away, without waiting for the background queue.
* Files that finish later, for example after a11yfy support repaired them, are now downloaded and saved automatically within about an hour.
* New "Send diagnostics" button on the settings page. Nothing is sent until you press it, and you can read the report first.

= 1.3.0 =
* Estimates, balances and limits are now shown in pages instead of credits: one page of a PDF is one page of your balance.
* Estimates follow the per-page rates sent by the a11yfy service, so they stay correct when prices change.
* The result of the a11yfy service now decides the status: a PDF in which it finds no PDF/UA errors is shown as "No errors found".
* New sites get the low-balance notice at 10 pages instead of 100.
* Updated free pre-check (engine 0.10.0): Reader-extended forms are no longer mistaken for digitally signed PDFs. Your PDFs are re-checked automatically.

= 1.2.0 =
* Monthly credit cap: credits of jobs that are still running now count against the cap, so parallel jobs can no longer overshoot it.
* Owner-password (permission-only) encrypted PDFs are no longer refused; only PDFs that need a password to open are blocked.
* Stronger free pre-check (engine 0.9.0): detects an empty tag structure and text that is marked but not connected to the tag structure, never reports a partial measurement as passed, and scores password-protected files as not accessible.
* Conservative saving mode never overwrites an existing file next to the original.
* Remediated in-place files get a cache-busting link, and page caches (LiteSpeed, W3 Total Cache, WP Rocket) are purged for the file after a fix or restore.
* Restoring the original brings back its earlier check result, and backups are cleaned up on restore or when the file is deleted.
* Visitor dialog uses the native, accessible dialog element; better error messages, focus handling and retry on temporary network errors.
* Visitor requests: correct handling of sites in a sub-directory, of visitors behind Cloudflare or a trusted proxy, and of IPv6 rate limits; request emails are matched case-insensitively for privacy export/erase.
* The dashboard shows queued fixes immediately, explains when the service found nothing to fix, and shows files the browser check could not read.
* New WP-CLI commands: wp a11yfy status, fix, restore, jobs and maintenance.
* Accessibility improvements throughout the admin screens (buttons instead of links, live announcements, focus management, target sizes, reduced motion).
* Tested with WordPress 7.2.

= 1.1.1 =
* Tested with WordPress 7.1.

= 1.1.0 =
* New "On demand" working mode: when a visitor clicks a PDF that is not accessible yet, an accessible dialog offers to open the document as-is or to request an accessible version by email. Remediation runs only on real demand.
* Visitors are notified by email as soon as the accessible version is ready; every dialog text (including the privacy note) and the notification email are fully customizable in Settings.
* The dialog inherits the typography of your theme, and on block themes the buttons follow your theme's button style automatically; alternatively you can pick an accent color.
* If the credit balance does not cover a visitor request, the request is parked, the site owner is warned by email, and remediation starts automatically once enough credits are available.
* Requester email addresses are stored only until the notification is sent (30-day retention), with WordPress privacy export/erase support.

= 1.0.0 =
* Initial release.
