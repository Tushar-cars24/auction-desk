# Auction Desk

A dashboard for Live, OCB, and Touch & Buy (C2D) auctions. Run it entirely in a
browser through a public static site, or use the standalone desktop application on Mac
and Windows. This project is independent of the Auction-Service repository.

| Edition | Open it with | Where requests run |
| --- | --- | --- |
| Browser | The public dashboard link | The user's browser tab |
| Desktop | The extracted Mac app or Windows launcher | A bundled local runner on the user's device |

The browser edition needs no installation or local server. Static hosting serves
the dashboard's static files. Each user's device still needs access to the
auction API, including the company network or VPN where required.

## Open the browser version

The public source repository is:
[Tushar-cars24/auction-desk](https://github.com/Tushar-cars24/auction-desk).
Open the live dashboard:
[https://tushar-cars24.github.io/auction-desk/](https://tushar-cars24.github.io/auction-desk/).
Deployment and public HTTPS access were verified on 29 December 2026. The page
and all required static assets returned HTTP 200 and matched the tested
build. The [successful deployment run](https://github.com/Tushar-cars24/auction-desk/actions/runs/52397659729)
records the initial public release.

The **Deploy Auction Desk to GitHub Pages** workflow runs offline checks, builds
the static dashboard, and publishes it on pushes to `main`. It can also be run
manually from the repository's Actions tab. In **Settings > Pages**, select
**GitHub Actions** as the publishing source. GitHub documents this setting in its
[publishing-source guide](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site).

See [the GitHub Pages guide](docs/github-pages.md) for deployment, local preview,
API requirements, and troubleshooting.

Version 1.3.2 uses `https://auction-service-stage.qac24svc.dev` for all three
auction types. Live keeps `/internal/v1/auction`; OCB and Touch & Buy use
`https://auction-service-stage.qac24svc.dev/v1/requestBid`.
To update an existing browser tab, finish the
active queue and export results, then hard reload with Command+Shift+R on Mac or
Ctrl+Shift+R on Windows. Check that the sidebar shows **v1.3.2** and Review
requests shows the service host. Saved settings that use the old
`auction-api-stage.qac24svc.dev` default migrate to the new default; custom
origins remain available in Connection settings.

Choose an auction type, enter car IDs and business values, then select **Review
requests**. Use **Dry run** to simulate the queue or **Run workflow** to send the
reviewed batch. Public defaults have empty car lists and a blank bid operator
identity; enter the appropriate values before running an auction.

Keep the browser tab open while a queue is active. Queue and run history are
held in that tab's memory and are lost on reload or close. Export CSV or JSON to
keep results. Browser requests always verify TLS and cannot override Cookie or
User-Agent headers. The API must permit the deployed origin through CORS.
Read-only staging preflights returned HTTP 204 for the GitHub Pages origin on
the auction, request-bid, bid, and mark-over routes, including the bid headers.
Actual responses also need CORS permission for this origin. No live auction,
bid, or mark-over POST was sent to verify business execution during this update.

## Choose the workflow

The workflow dropdown is available for each of Live, OCB, and Touch & Buy.
Each type remembers its selection and settings in this tab's memory.

| Selection | Requests for each car |
| --- | --- |
| Only run auction | Start the selected auction. |
| Run auction and place bid | Start the auction, then place the bid after confirmed auction success. |
| Run auction, place bid and mark over | Start, bid, then call mark over after confirmed bid success. |

For either bid workflow, set a positive bid amount and paste your current token
into **Session token** beside the app badge. The configured fixed Device ID is
sent as `X-Device-Id` on every external API request. Its single source is
`DEFAULT_DEVICE_ID` in `backend.py`; browser builds receive it through bootstrap
defaults. It is not shown on the page, and per-request device overrides are ignored.
The token remains in session memory and is redacted from review, results, and
exports. No login token is included in the public site.

**Review requests** shows every planned step. Dry runs simulate all selected
steps without auction API traffic and can run without a token. Real bid workflows
reject a missing token before starting any auction. An adjustable delay between
steps defaults to one second, separate from the delay between cars.

A failed or unconfirmed step skips later steps for that car. Other cars continue
unless the run is stopped. **View details** shows each step's request, response,
and status; chained CSV exports contain one row per step, including skipped
steps. See [workflow behavior and acknowledgement rules](docs/workflows.md).

## Raise a PAI

The **PAI** tab has one section for OCB and one for Touch & Buy (C2D). Live auctions
have no PAI. Enter car IDs, the requested price, the bid amount, and your dealer
engine user. For each car the run:

1. starts the auction;
2. places the bid;
3. marks the auction over;
4. sends the start request again with `"requestType": "retail"` to raise the PAI.

Stage raises a PAI only when the car has a verified highest bid. Otherwise the same
request starts another OCB auction, and the run reports an error for that car.

## Migrate GS to NGS

The **GS to NGS migrate** tab calls `POST /v1/auction/migrate` once for each
appointment, with `sourceFlow: "GS_ASSURED"` and the `x-tenant: CATEGORY_PANEL`
header. It needs no session token.

Enter one appointment ID, or one per line for bulk. **Price** applies to every
appointment without its own price; to set one, add it after the ID, for example
`10010000002, 380000`. Stage migrates only GS assured appointments that qualify for
C2D. The results show its reason for each refusal.

## Mark auctions over

Open **Auction over** in the sidebar and choose **Manual auction over**, **Live
auction over**, **OCB auction over**, **Touch & Buy auction over**, or **All
auction over**. Manual mode accepts one or many car IDs. The other modes use
**Fetch auctions** to collect the selected authenticated dealer listings before
reviewing a batch. All mode combines all three listings and removes duplicate
car IDs. Fetching a list does not close any auction.

Paste a current dealer access token once in **Session token** beside the app
badge. It is shared across running auctions, bids, listings, and mark-over
requests. Manual mark-over can use the API without a token when permitted by the
service; automatic listing requires one. The fixed Device ID is supplied
automatically for all listing modes and mark-over requests. Changing the token or listing selection
invalidates the fetched list and its review. Ending the session clears it.

Review the full ID list, then choose **Dry run** or **Run workflow**. Each actual
request posts only the numeric car ID to `/v1/auction/trigger/over`; success
requires HTTP 2xx and the literal response `true`. History and exports show
per-car outcomes. See [the Auction over guide](docs/auction-over.md) for listing
pagination, access scope, limits, and unsupported-response handling.

Version 1.3.2 supports both the raw Catalog Touch & Buy response and CAPI's
app-facing grouped response with flat pagination. It also handles the BFF's
removal of empty car arrays while still requiring complete page and snapshot
metadata. See the Auction over guide for the exact contracts.

## Share and open the desktop version

Send a recipient one complete ZIP from `share/` matching their computer. They do
not need the source repository, Python, Node.js, Java, Maven, a database, or a
hosted dashboard. The runtime is included and the computer's existing browser
displays the interface.

| Computer | Package | After extracting the entire ZIP |
| --- | --- | --- |
| Mac with Apple Silicon | `AuctionDesk-macos-arm64.zip` | Open `AuctionDesk.app`. |
| Windows x64 | `AuctionDesk-windows-x86_64-portable.zip` | Open `AuctionDesk/Start Auction Desk.cmd`. Keep every extracted file and folder together. |

The current Mac package targets Apple Silicon. An Intel Mac package can be built
on an Intel Mac or with the manual build workflow. Packages are specific to their
operating system and CPU architecture. Existing installed apps stay on their
installed version until replaced with a newly built package.

The launcher serves the dashboard only on `127.0.0.1` on the local computer,
using an available port. Keep it open during use. **Quit app** stops the launcher;
closing the browser tab alone does not reliably stop it. On Windows, closing the
console or pressing Ctrl+C also stops it. Desktop history contains the most
recent 50 runs in the launcher process; export before quitting.

Local packages are unsigned and are not notarized. The operating system may show
a trust or publisher prompt. Organization-wide distribution can use packages
signed and, on macOS, notarized through the organization's distribution process.
The Windows portable package has been assembled and checked on a Mac; native
execution on a Windows device remains unverified.

## Create stage appointments

The GitHub Pages dashboard creates appointments through a small helper on your
computer. It asks for no GitHub token and the public site holds no credentials.

On a Mac, each person pastes this into Terminal once:

```sh
curl -fsSL https://tushar-cars24.github.io/auction-desk/setup.sh | bash
```

It needs Python 3.11 or later and a GitHub login that can push to the private
`CSPL-CARS24/c2b-inspection-service` repository. It keeps its files in
`~/.auction-desk`, runs the helper in the background, and starts it at every login.
Run it again to update after a dashboard release. Then open the dashboard in
Chrome, choose **Create new appointment**, and choose **Allow** when Chrome asks to let the site reach apps on
this device. Remove the helper with
`python3 ~/.auction-desk/app/appointment_helper.py --uninstall`. Its log is
`~/Library/Logs/AuctionDeskHelper.log`.

To use your own checkouts, keep the harness at `~/Desktop/c2b-stage-harness` on a
branch that has `tools/dashboard_appointments.py` and run
`python3 appointment_helper.py --install` here. On Linux, leave out `--install` and
keep the terminal open.

**Check availability** reads the stage slots and writes nothing. **Create
appointments** books the reviewed batch and takes it through QC. The page then
shows the appointment IDs, car IDs, QC status, and Viz status.

When this computer has the stage lead-service and PHP credentials, the harness
books directly. Otherwise the helper pushes a request branch with your git login,
and the private Actions runner books the batch with its own stage credentials.
The runner checks the slots again first and books nothing if they changed. It
accepts up to 25 appointments per batch. If the helper closes during a batch, the
runner carries on and the helper picks the result up when you start it again.

The helper listens on `127.0.0.1:47824` only, answers only the published
dashboard's origin, and exposes only the appointment routes. Every appointment is
recorded under the CARS24 email from `C2B_STAGE_EMAIL` or the harness checkout's
Git configuration. To try a local build of the site, add
`--preview-origin http://localhost:8000`.

### Local desktop

Open **Create new appointment** in the desktop edition on a stage-connected Mac or
Linux machine. The launcher uses the separate C2B stage harness checkout. It
looks for it at `~/Desktop/c2b-stage-harness` by default. Set
`C2B_STAGE_HARNESS_DIR` before launching Auction Desk if the checkout is elsewhere.
The harness needs Python 3.11 or later with access to the stage TLS trust store.
The launcher uses `python3` from its PATH. Set `C2B_STAGE_PYTHON` to the full
path of the `python3` that works with the harness if you have multiple installations.

Set `C2B_STAGE_EMAIL` to your CARS24 email in the launcher environment or use
the CARS24 email in the harness checkout's Git configuration. Exact-slot
bookings and QC use the harness's configured stage lead-service and PHP
credentials, or the private Actions runner when this computer has none. Vehicles
outside its saved catalogue profiles also need the stage vehicle catalogue
credential, here or as the runner's `CLI_VEHICLE_CATALOGUE_BASIC` secret. Without it
the slots are shown, but nothing is booked. Configure those through the harness's existing
credential setup or in the launcher environment. The form never receives them.

Choose the **Appointment type** first. It fixes the car region and the store: `C2B`
books at HI-Mumbai, region `27`, and `C2D` books at Lajpat Nagar, region `5`. Stage
takes the region from the store, so a manual booking needs a store in that region.

Choose **Random car** to give each appointment a random make and model from the
cars in the harness's `fixtures/stage/dashboard-cars.json`. A car repeats only after
every car has been used. The review lists the cars, and the results show which car
each appointment got. Every listed car has a verified profile in the harness, so none
needs the vehicle catalogue credential.

Choose **Prefilled** (C2D only) to use the verified Lajpat Nagar Swift VXI preset. It
preserves the preset's full inspection report settings, including blank
insurance, Karnataka registration state `19`, and car region `5`.
Choose **Manual entry** to edit the make, model, variant, their IDs, year,
registration state ID, insurance type, car region, GS flag, and booking location.
The GS flag (`gsFlag`) starts at `0`. The Viz check compares it with the report. For `1`,
the harness asks the inspection service to save the flag before QC, but stage may not keep
it; Viz then shows a `gsFlag` mismatch. The flag alone does not start a GS auction. That
needs `isGSInventoryBuy` and `instantTP` in the Live auction payload.
Manual entry starts with the preset's displayed values when it is available.
Choose **Check availability** to validate the data and review slots, then
**Create appointments** to book the batch and take it through QC.
The results show appointment ID, car ID, QC status, and Viz event status.
Use **Refresh Viz status** to recheck any pending or mismatched reports.

The latest job and its partial results survive browser reloads and launcher
restarts on the same device. They are kept under the harness state directory
(`C2B_STAGE_STATE`). If an interrupted job reports in-flight bookings, check
their stage state before submitting a replacement batch.

## Request behavior

| Type | Default API origin | Endpoint |
| --- | --- | --- |
| Live | `https://auction-service-stage.qac24svc.dev` | `/internal/v1/auction` |
| OCB | `https://auction-service-stage.qac24svc.dev` | `/v1/requestBid` |
| Touch & Buy (C2D) | `https://auction-service-stage.qac24svc.dev` | `/v1/requestBid` |

OCB and Touch & Buy use the latest supplied ten-field RequestBid format. Each
selected car replaces the example ID below with a JSON number:

```json
{
  "requestedC24Quote": 0,
  "carId": 123456,
  "requestType": "pll",
  "dealer_engine_user": "",
  "requestedC24QuoteStatus": "Request",
  "device_source": "visualization_panel",
  "ocbAcceptanceProbability": "",
  "requestedHb": 600000,
  "isCustomerOcb": true,
  "leadPrice": 5000
}
```

The example ID is synthetic. Supply an appropriate operator identity and review
business values for the selected cars. Public source presets start with empty
car lists for all three types and blank operator identities for both bid types.
These defaults also apply to new desktop packages built from this source. The
static browser build enforces the same empty lists and bid identities in its
published bootstrap data.

Live keeps its string `carId` and receives a fresh `start_time` from the device's
clock at dispatch. Queue and result IDs are shown as normalized text. The earlier
bid fields `dliteHighestBidder`, `isNightAuction`, `utm_source`,
`skipValidationsList`, and `acceptanceProbability` are absent from the default bid
body. The original scripts are not required at runtime.

Connection settings provide separate Live and bid origins. Review shows the
complete destination before dispatch. IDs are validated and deduplicated in input
order. Requests run sequentially with a default one-second gap and a 30-second
timeout. There are no automatic retries. **Stop queued requests** prevents later
cars from being sent; an in-flight request may still finish. After a timeout,
connection failure, reload, or shutdown, verify the auction's state before
resubmitting because the API may already have applied the request.

In auction-only mode, an HTTP 2xx response records HTTP acceptance; inspect the
body for the business outcome. Chained workflows also require the application
acknowledgements described in the workflow guide. HTTP 401, 403, and 412 require
their response details and, where needed,
server logs. Authorization requirements are controlled by the API. Changing the
request contract or publishing the interface does not establish that every car
will be accepted. Reviewing requests and running a dry run make no auction calls.

The desktop runner sends a descriptive `AuctionDesk` User-Agent and supports an
explicit advanced-header override. Its default header corrected an observed
Cloudflare HTTP 403 with `error code: 1010` for urllib's original signature.
Desktop TLS verification is enabled by default, with an explicit staging bypass
available in connection settings. Packaged builds include public CA roots.
Desktop-only cookie and TLS settings do not apply to the browser edition.

## Work on the source

Run these commands from the standalone project root. Python 3.12 runs the desktop
application using its standard library:

```sh
python3 app.py
python3 app.py --no-browser --port 8765
python3 app.py --self-test
```

The default desktop port is selected automatically. `--self-test` checks assets
and all three dry-run flows without contacting staging. The static browser build
uses `python3 build_pages.py`; see [the preview guide](docs/github-pages.md#public-defaults-and-local-preview).

Developer checks:

```sh
python3 -m unittest discover -s tests -v
node --test tests/test_ui_state.cjs tests/test_browser_api.cjs
```

Node.js and Python are maintainer tools for checks and builds. Published browser
users and portable desktop recipients do not need to install them. Automated
tests use mocked network responses or local mock APIs and do not start auctions.

## Build desktop packages

Only a build machine needs Python and `requirements-build.txt`. Build on each
target operating system and CPU architecture:

```sh
python3 -m venv .venv
.venv/bin/python -m pip install -r requirements-build.txt
.venv/bin/python build.py
```

On Windows, use `python` and `.venv/Scripts/python.exe`. `build.py` checks the
packaged application with `--self-test` and creates an OS/architecture archive in
`dist/`. macOS builds a `.app`; native Windows builds a single `AuctionDesk.exe`.
Linux native builds are also supported. Share the complete archive.

A Mac or Linux build machine can assemble the Windows x64 portable folder with
the verified official embeddable runtime:

```sh
.venv/bin/python build_windows_portable.py
```

The builder downloads the pinned Python runtime, verifies its SHA256, and bundles
the app, runtime, public CA roots, and licenses. An offline build can pass
`--runtime-zip /path/to/runtime.zip`. The default output is
`dist/AuctionDesk-windows-x86_64-portable.zip`; the runtime's source and verified
hash are retained in `runtime-source.json`.

After building, run `python3 package_share.py` to collect recipient archives,
launch instructions, and checksums in `share/`.

## Build automation

[Pages deployment](.github/workflows/pages.yml) runs on `main` pushes or manual
dispatch, checks the code, builds the generated site, and publishes it to GitHub
Pages after the build passes. It uses GitHub's
[official Pages deployment flow](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages)
with scoped job permissions. The workflow sends no auction requests.

[Desktop packaging](.github/workflows/build.yml) remains manual and builds native
Windows, Apple Silicon Mac, Intel Mac, and Linux archives. Download and share the
archive inside each workflow artifact. It does not publish the browser site.
