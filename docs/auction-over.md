# Auction over

Open **Auction over** from the sidebar. The section offers five modes:

| Mode | Source of car IDs |
| --- | --- |
| Manual auction over | A single ID or comma, space, semicolon, or line-separated IDs. |
| Live auction over | All returned pages of the Live catalog. |
| OCB auction over | All returned pages of the OCB catalog. |
| Touch & Buy auction over | All returned pages of the C2D listing. |
| All auction over | All three listings, deduplicated by car ID. |

The automatic modes operate on the listings visible to the authenticated dealer.
They do not promise access to every auction in the platform or auctions started
after the list was fetched. Review the fetched IDs and refresh the list when a
new snapshot is needed. The server's current state controls each mark-over result.

## One session token

Paste the current dealer access token in **Session token** beside the Local app
or Browser app badge. A Bearer prefix is optional. The shared token takes
precedence over a copied Authorization header and is sent to the selected auction
API, the catalog service, and the dealer API gateway. Live/OCB listing bodies also
receive the token; bid bodies use the same token in `tokenNo`. C2D uses the header
without adding an unrequested token body field. Every external API request also
uses the configured fixed `X-Device-Id`. Its single definition is
`DEFAULT_DEVICE_ID` in `backend.py`; the browser reads bootstrap defaults. The
Device ID is not shown on the page, and caller-supplied device overrides are ignored.
The configured ID is intentionally public configuration; the login token remains
session-only.

There is no token embedded in source or generated assets, and no automatic login
or refresh API. Credentials remain in session memory and are redacted from
review, run history, errors, and exports. End session clears them. Changing shared
credentials invalidates a fetched list and pending review; a running batch keeps
its already-reviewed private configuration until it finishes.

## Fetch, review, run

Manual mode needs no listing request. Enter the IDs and select **Review
requests**. Automatic modes require a token and **Fetch auctions** first. The
fetch completes all selected listings before making a batch available. No
mark-over request is sent during discovery. **Stop fetching** cancels discovery;
a failed or cancelled fetch does not expose a partial runnable batch.

Review shows the full normalized ID list and destination before dispatch. A dry
run prepares the mark-over calls without sending them. A real run calls:

```text
POST https://auction-service-stage.qac24svc.dev/v1/auction/trigger/over
Content-Type: application/json
```

```json
{"carId": 123456}
```

The example ID is synthetic. Each car is sent sequentially using the configured
delay and timeout. There are no retries or mutation redirects. Success requires
both HTTP 2xx and the response body parsing as literal boolean `true`; HTTP 200
with `false` is recorded as failure. A failed car does not stop the next car.
Stopping the queue prevents later calls but cannot undo an in-flight request.
After an uncertain response, verify the server's state before resubmitting.

## Listing contracts

Live and OCB use `https://catalog-service-stage.qac24svc.dev/v2/catalog` with the
supplied `tab_name` values `bidding` and `ocb`. Touch & Buy uses
`https://dealer-api-gateway-stage.qac24svc.dev/c24-bff/api/v1/listing?ignoreEmptyDetail=true`
with `tabName: C2D`. Requests retain the supplied filters and flags while updating
the page, session timestamp, and runtime credentials. Browser-managed User-Agent,
Cookie, and copied tracing headers are not overridden.

The legacy catalog requires numeric `status: 200`. Cars come only from
`detail.filtered.cars` and `detail.other.cars`, using each item's
`carInfo.carId`. Recommendation rails and `appointmentId` are excluded. Requests
start at page 1 and forward `servedTimestamp` as `served_time_stamp`. Completion
uses the reported total and audited page progression; the service's legacy
`isLastPage` flag alone is unreliable. Restricted listings and inconsistent
counts fail rather than claiming to enumerate all cars.

Touch & Buy has two source-backed listing formats. The raw Catalog response has
`cars`, `sessionTimestamp`, and nested `pagination` with zero-based `currentPage`,
`pageSize`, `totalCount`, and `totalPages`. CAPI's app listing response instead
partitions the same cars into `filtered.cars` and `other.cars`, and exposes
`currentPage`, `totalPages`, `totalCount`, and `sessionTimestamp` directly on the
listing object. Its `ApiResponse` envelope uses uppercase `SUCCESS` and `data`:

```json
{
  "SUCCESS": true,
  "status": 200,
  "data": {
    "filtered": {"cars": [{"carInfo": {"carId": 123456}}], "total": 1},
    "other": {"cars": [], "total": 0},
    "currentPage": 0,
    "totalPages": 1,
    "totalCount": 1,
    "sessionTimestamp": 1234567890
  }
}
```

The example is synthetic. Both formats are supported at the root or an explicit
`detail` or `data` envelope. Exactly one listing format and container must be
present. IDs come only from the known arrays' `carInfo.carId`; recommendation
rails and appointment IDs are excluded. Group-level totals are global counts
and are not used as page lengths or to prove completeness.

The BFF returns the configured mapping directly and removes empty arrays and
maps recursively. A valid empty `cars` array can therefore disappear, including
an empty group on a page that contains cars in the other group. The parser
handles these omissions only with the full metadata for a recognized format.
Missing car rows with a positive expected page count remain failures.

The submitted page limit is 10. CAPI omits `pageSize`, so its flat metadata uses
that same shared request limit. Both formats must have consistent page numbers,
`totalPages = ceil(totalCount / pageSize)`, and exactly the expected number of
rows for the page's offset. The session timestamp must be positive and remain
unchanged after the first page; it is forwarded in epoch seconds. Missing or null
timestamps cannot confirm an empty CAPI response. Explicit `SUCCESS: false` or a
nonboolean success flag rejects the listing even when HTTP status is 200.

The modern dealer gateway matches `/c24-bff/**`, removes the first path segment,
and forwards the supplied endpoint to BFF `/api/v1/listing`. No response wrapper
is attached to that gateway route.

These contracts are traced through the local `capi-service` ListingController,
C2dListingAggregator, CatalogSearchClient, ListingResponseCombiner, and
ListingAppResponse; Catalog-Service's C2dTabProcessor and SearchResponseV2; and
BFF Engine.Execute/removeNullFields. The active BFF aggregation is loaded
remotely and is absent from the checkout, so an additional unsupported mapping
still stops discovery. The parser never recursively searches arbitrary JSON for
IDs. No partial list is marked over after invalid metadata, duplicate IDs,
changed snapshots, unsupported cursors, or an error on any page.

Listings are a snapshot rather than an atomic database transaction. Dynamic
changes may invalidate pagination and require another fetch. API network/VPN,
authorization, and CORS rules still apply on each user's device.

## Verification

Development checks use synthetic credentials, local mock APIs, and mocked browser
fetches. Read-only CORS preflights allow the hosted origin and listing headers.
No live auction, bid, or mark-over POST is sent by the automated checks. Neither
a successful preflight nor an offline test proves a live dealer's authorization
or the current remote BFF mapping.

## HTTP 400 diagnostics

Catalog-Service's `DealerSessionIdentityResolver` requires a valid Device ID
even though the controller declares the header optional for request binding. A
missing or invalid value raises `X-Device-Id is missing or invalid`, which the
controller advice returns as HTTP 400. The dashboard validates this requirement
on its configured identity and supplies the fixed ID on all external API calls.
Users do not need to enter a Device ID.

A failed listing request displays its source, page, fixed endpoint, HTTP status,
and a bounded, sanitized server error message. Credentials are removed before
message truncation; request dumps and stack traces are omitted. This diagnostic
can distinguish the Device ID validation from other server-side 400 responses.
No partial list becomes runnable after an HTTP error.
