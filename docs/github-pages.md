# Run Auction Desk on GitHub Pages

The browser edition runs its queue in the user's browser. GitHub Pages serves
static HTML, CSS, JavaScript, and sanitized request templates; it does not execute
the Python auction runner. A recipient opens the published link without
installing Python, Node.js, or a desktop launcher.

The public source repository is
[Tushar-cars24/auction-desk](https://github.com/Tushar-cars24/auction-desk).
The live dashboard is
[https://tushar-cars24.github.io/auction-desk/](https://tushar-cars24.github.io/auction-desk/).
On 29 December 2026, the [Pages deployment run](https://github.com/Tushar-cars24/auction-desk/actions/runs/52397659729)
succeeded. Public HTTPS checks returned HTTP 200 for the dashboard and all
required static assets, which matched the tested build. This verifies the
published interface; a successful auction POST remains unverified.

## Version 1.3.0 and request routes

All three auction types default to `https://auction-service-stage.qac24svc.dev`.
OCB and Touch & Buy now use `/v1/requestBid`. Live keeps its existing
`/internal/v1/auction` path, and all payload formats remain the same:

| Type | Full default request URL |
| --- | --- |
| Live | `https://auction-service-stage.qac24svc.dev/internal/v1/auction` |
| OCB | `https://auction-service-stage.qac24svc.dev/v1/requestBid` |
| Touch & Buy (C2D) | `https://auction-service-stage.qac24svc.dev/v1/requestBid` |

After the updated deployment succeeds, finish any active queue and export its
results before hard reloading the dashboard. Use Command+Shift+R on Mac or
Ctrl+Shift+R on Windows, check for **v1.3.0** in the sidebar, and inspect the full
URL in Review requests. Saved `auction-api-stage.qac24svc.dev` defaults migrate
to the service host. Custom origins remain available in Connection settings.
Existing desktop installations need a newly built package to update their
runner; refreshing their browser tab alone does not replace the installed app.

A previous read-only GET to the service host's `/v1/requestBid` route returned
HTTP 401. A GET response does not establish the result of an auction POST.
Authorization requirements remain controlled by the API; no successful auction
POST has been verified for this revised route.

## Enable publishing

1. In the repository, open **Settings > Pages**. Under **Build and deployment**,
   set **Source** to **GitHub Actions**. GitHub documents this setting in its
   [publishing-source guide](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site).
2. Push a change to `main`, or open **Actions > Deploy Auction Desk to GitHub
   Pages > Run workflow** and choose `main`.
3. Wait for both the build and deploy jobs to succeed. Open the URL shown in the
   deployment's `github-pages` environment or in **Settings > Pages**.
4. Open that URL on a device with access to the configured auction API. Configure
   a test batch and use **Dry run** to check the queue before a real auction.

The public repository is eligible for Pages on GitHub Free. GitHub documents
[Pages availability](https://docs.github.com/en/pages/getting-started-with-github-pages/what-is-github-pages).

The workflow in `.github/workflows/pages.yml` runs offline Python and JavaScript
checks, builds `site/` with `build_pages.py`, and uploads only that generated
directory as the Pages artifact. Both pushes to `main` and manual runs publish
the dashboard after the build passes. Relative asset URLs support the repository
subpath. Deployment uses GitHub's official Pages actions, scoped Pages and
identity-token permissions, and the `github-pages` environment. Concurrent runs
are serialized without canceling an in-progress run. See GitHub's
[custom Pages workflow guide](https://docs.github.com/en/pages/getting-started-with-github-pages/using-custom-workflows-with-github-pages).

To update the hosted dashboard, commit the intended source revision and push to
`main`; check that its deployment succeeds. A build artifact alone does not mean
the site has been published.

The separate **Build portable Auction Desk** workflow remains manual and produces
desktop packages. It does not publish the Pages dashboard. Existing desktop
installations remain on their installed version until replaced with a new build.

## Use the browser dashboard

Choose Live, OCB, or Touch & Buy, enter car IDs, and review the configuration.
Public browser defaults contain no operational car lists. For OCB and Touch &
Buy, enter the appropriate operator identity before sending a real request.
Review the exact URL, headers, and payload, then choose **Dry run** or **Run
workflow**. A dry run makes no auction API calls.

Keep the tab open while a queue is active. Closing or reloading it can stop later
requests and lose the queue's progress and history. Browser timers can also slow
down when the tab is in the background or the device sleeps. An in-flight request
may already have changed the remote auction even if its result is lost. Check
the auction's state before resubmitting after an uncertain outcome.

Queue and run history live in the current tab's memory. Export CSV or JSON before
closing or reloading. Each tab and device runs independently; GitHub Pages does
not provide a shared queue, scheduler, or durable run database. Requests run one
car at a time and are never retried automatically. Auction-only mode records
HTTP acceptance; chained workflows also require the application acknowledgements
documented in the workflow guide before sending the next step.

## API access from a browser

The browser sends auction requests directly to the configured API. GitHub Pages
hosts the interface; it does not relay API traffic or provide company-network
access. The user's device still needs any required VPN and a valid certificate
chain for the API.

Cross-origin calls require the API to allow the deployed site's origin, `POST`,
and the request headers through CORS. Read-only staging preflight checks returned
HTTP 204 for the Pages origin on the auction, request-bid, bid, and mark-over
routes, including the supplied bid headers. No live auction, bid, or mark-over
POST was sent to verify business execution during this update. The actual response,
including error responses, must also include appropriate CORS headers for the
browser to read it.

The browser always verifies TLS certificates. It controls Cookie and User-Agent
headers, so these cannot be supplied through the browser dashboard's advanced
headers. The desktop application's TLS bypass and descriptive User-Agent header
apply only to its Python runner. Do not copy a desktop header override into the
browser form expecting the browser to send it.

If a request reports a network or CORS failure, inspect the browser's developer
tools and the API's server logs. A browser may conceal the HTTP status and body
when CORS permission is missing. HTTP 403 or 412 responses that are readable
should be investigated using their response bodies and server logs; publishing
the interface does not change the API's validation or authorization behavior.

## Public defaults and local preview

The static build clears car lists and the bid operator identity in its bootstrap
data. It does not embed a session cookie, authentication token, or API secret.
The public source presets also have empty car lists and blank bid operator
identities, so new desktop packages start with the same defaults. Enter values
in the dashboard at runtime. Exported runs may contain operational data,
so keep them in the appropriate local location rather than adding them to the
published assets.

The public repository contains the source code; the public site exposes the
generated frontend and its sanitized request templates. This setup does not add
a login to the dashboard or alter authorization at the auction API.

Maintainers can check and preview the generated site from the project root:

```sh
python3 -m unittest discover -s tests -v
node --test tests/test_ui_state.cjs tests/test_browser_api.cjs
python3 build_pages.py
python3 -m http.server 8000 --directory site
```

Open `http://localhost:8000` for this development preview. These tools are build
requirements for maintainers; users of the published dashboard need only a
browser. A local preview has a different origin from the hosted site, so its API
CORS result may differ. The generated `site/` directory is ignored by Git and is
rebuilt by the publishing workflow.

## Auction, bid, and mark-over workflows

The three-mode workflow selector is available for each auction type. The entire
sequence runs in the current tab, one car at a time. See
[the workflow guide](workflows.md) for request contracts, session-only bid
credentials, strict success acknowledgement checks, cancellation, and exports.
The publishing workflow never receives the operator's runtime token.

## Auction over and shared credentials

The Auction over section supports manual IDs and the Live, OCB, Touch & Buy, and
combined dealer listings. A single password field beside the app badge supplies
the runtime access token across all API requests. The token is never added to
GitHub, bootstrap data, local storage, or exported runs. Fetching listings is
separate from reviewing and running mark-over requests.

Read-only CORS OPTIONS checks on both listing endpoints returned HTTP 204 for
the Pages origin and the requested authentication and device headers. This
checks preflight permission, not authenticated listing completeness or a
successful auction mutation. See [Auction over](auction-over.md) for pagination
and response-validation behavior.
