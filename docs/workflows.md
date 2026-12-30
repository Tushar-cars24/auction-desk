# Auction workflows

Each auction type offers **Only run auction**, **Run auction and place bid**, and
**Run auction, place bid and mark over**. The default is auction only. Settings
are held in memory separately for each selected auction type. Credentials come
from the shared **Session token** beside the app badge. All API calls also use
the configured fixed Device ID.

All requests for a car finish before the next car begins. The configured delay
between steps is separate from the delay between cars. Neither engine retries a
request automatically or follows a redirect for these mutations.

The **PAI** tab runs a fourth workflow, for OCB and Touch & Buy only: start, bid,
mark over, then raise the PAI. Both runners refuse it for Live.

## Request sequence

All stages use the selected API origin, normally
`https://auction-service-stage.qac24svc.dev`.

| Stage | Method and path | Runtime values |
| --- | --- | --- |
| Live start | `POST /internal/v1/auction` | Selected car ID and a fresh local start time. |
| OCB / Touch & Buy start | `POST /v1/requestBid` | Selected numeric car ID. |
| Place bid | `POST /v1/bid` | Numeric car ID, selected bid amount and flags, session token. |
| Mark over | `POST /v1/auction/trigger/over` | Body contains only the numeric `carId`. |
| Migrate GS to NGS | `POST /v1/auction/migrate` | `appointmentId`, `price`, and `sourceFlow: "GS_ASSURED"`, with `x-tenant: CATEGORY_PANEL`. Runs alone, without the session token. |
| Raise PAI | `POST /v1/requestBid` | The start request again, with `requestType: "retail"`. |

The bid template preserves the supplied fields: `auctionType`, `highestBidder`,
`isMaxBid`, `isParticipated`, `oneClickBuy`, `applyHighestBidDnpLogic`, and
`utm_source`, alongside the bid amount and dynamic identifiers. `oneClickBuy`
defaults to true and `auctionType` to an empty string for all three types. The
Auction-Service code chooses its bidding strategy from the actual auction state
and label. The dashboard does not invent a Live/OCB/C2D string discriminator.
Operators can edit bid flags in **Advanced bid payload**.

For a bid, the same normalized session token is sent as `Authorization: Bearer
<token>` and as the body `tokenNo`. **Session token** accepts a token with or without
the Bearer prefix. The fixed **Device ID** uses the exact `X-Device-Id`
header on every external request. The client also sends the supplied Accept and JSON content types,
`utm_source: android`, `versionCode: 472`, `deviceTimeZone: Asia/Calcutta`, and a
fresh `startTime`. Browser-managed User-Agent headers and copied trace IDs are
not sent as application overrides. The shared token is also applied to auction
start and mark-over Authorization headers when supplied. Existing advanced
Authorization headers are replaced by the shared token for that session.

## Success acknowledgements

For chained workflows, an HTTP 2xx response is necessary but insufficient. The
client reads the documented application acknowledgement before sending the next
request. `ServiceResponse` serializes its business response under `detail`.

| Stage | Required acknowledgement after HTTP 2xx |
| --- | --- |
| Live start | Numeric `status: 201`, `detail.success: true`, and a positive `detail.auctionId`. |
| OCB / Touch & Buy start | Numeric `status: 201` and a positive `detail.auctionId`. A quote ID alone is insufficient. |
| Bid | `detail.bidSuccess: true`, with no failure envelope. |
| Mark over | The response body parses as the literal boolean `true`. |
| Migrate GS to NGS | A non-empty `resultantFlow`. |
| Raise PAI | Numeric `status: 201` and a positive `detail.requestedC24QuoteId`. An `auctionId` instead means stage started another OCB, so no PAI was raised. |

Failure flags, error envelopes, missing acknowledgements, HTTP errors, timeouts,
and unreadable responses prevent subsequent stages for that car. They appear in
the result alongside skipped stages. A failed car does not prevent the next car
from running unless the operator stops the queue. Auction-only mode retains the
existing HTTP-acceptance result behavior; inspect its response body for the
auction's business outcome.

The service can return HTTP 200 with `detail.bidSuccess: false`, and the over API
can return HTTP 200 with body `false`. These are failures for the chain. An OCB
or C2D acceptance can also close an auction inside the bidding service itself;
choosing auction + bid does not override that server behavior. An additional
mark-over call may therefore report that an auction is already over. Its actual
response is recorded rather than assumed successful.

## Credentials, review, and history

The public source and generated assets contain no operator login token. The
configured fixed Device ID is intentionally included in bootstrap defaults.
Enter a current token once in **Session token**. It is shared across the dashboard. Real bid workflows validate it
before sending the first auction request; dry runs may omit it. The token is not
verified locally against the service or refreshed through an invented auth API.

Preview, history, per-step records, errors, and JSON/CSV exports redact sensitive
fields and known credential echoes. Private execution configuration is separate
from those public snapshots and is discarded after the run finishes. Ending the
session clears credential fields, in-memory drafts, and reviewed configuration;
an in-flight API call may still complete before its private execution data can
be discarded.

Review freezes the selected steps, amounts, and credentials for that run. Editing
the form after reviewing does not modify an already reviewed or running batch.
Create a fresh review to use different values. Changing shared credentials also
invalidates a fetched Auction over list and any pending review. Chained CSV exports add Workflow
and Step columns and contain one row per step, including skipped stages.
Auction-only CSV retains its existing columns. Spreadsheet-formula escaping is
applied to response text in both cases.

## Stopping and verification

Stopping cancels queued cars and any later steps for the current car, including
mark over after an in-flight bid. It does not abort a request already sent. A
timeout or closed tab can leave delivery uncertain; verify the service's state
before running that operation again.

Development checks use loopback or mocked APIs, synthetic credentials, and dry
runs. Read-only preflight checks confirmed that the hosted origin can request
the bid headers and mark-over JSON request. No live auction, bid, or mark-over
POST was sent during implementation. Actual API authorization, validation,
negotiation, acceptance, and already-over outcomes remain server-controlled.
