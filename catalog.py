"""Source-backed listing contracts used by Auction over discovery.

Only the named car arrays are accepted; appointment IDs and arbitrary nested IDs
are never auction identifiers. This module performs no network I/O.
"""
from __future__ import annotations

import copy
import math
import re

CATALOG_URL = "https://catalog-service-stage.qac24svc.dev/v2/catalog"
C2D_URL = "https://dealer-api-gateway-stage.qac24svc.dev/c24-bff/api/v1/listing?ignoreEmptyDetail=true"
MAX_DISCOVERY_PAGES = 1000
MAX_DISCOVERY_CARS = 10000
MAX_LISTING_RESPONSE_BYTES = 2 * 1024 * 1024
SORT = [{"key": "sort", "subItems": [{"key": "1", "order": "desc", "subTitle": "Cars24 Recommended", "title": "Cars24Recommended", "label": "Default", "default": True}], "title": "Sort by", "type": "sort"}]


def validate_listing_device(source, device_id):
    """Legacy catalogs require a safe device ID in their session resolver."""
    if source in {"live", "ocb", "all"} and (
            not isinstance(device_id, str) or not re.fullmatch(r"[A-Za-z0-9_-]{8,128}", device_id)):
        raise ValueError("The configured Device ID (X-Device-Id) is invalid for Live and OCB listings: "
                         "use 8–128 letters, numbers, underscores, or hyphens.")


def listing_request(source, page, token, timestamp, metadata):
    """Return the supplied listing format with only source-defined pagination."""
    shared = {"filters": copy.deepcopy(SORT), "searchFilter": [], "dynamicFiltersV2": [], "utm_source": "android"}
    if source == "c2d":
        return C2D_URL, dict(shared, sessionTimestamp=metadata.get("sessionTimestamp", timestamp),
                            pagination={"page": page, "offset": 0, "limit": 10}, query="", type="text_search",
                            visibleAppointmentIds=[], tabName="C2D", dynamicFilters=[])
    shared.update(isReload=True, page=page, token=token, ocb_toggle=False,
                  served_time_stamp=metadata.get("servedTimestamp", 0))
    if source == "live":
        shared.update(isFirstLaunch=True, source="live view", visibleAppointmentIds=[],
                      auction_id_offset=metadata.get("auctionIdOffset", ""), tab_name="bidding", requestType="normal")
    elif source == "ocb":
        shared.update(search_text="", type="full", earlyAccess=False, tab_name="ocb")
    else:
        raise ValueError("Unknown listing source.")
    return CATALOG_URL, shared


def _integer(value, name, minimum=0):
    if isinstance(value, bool) or not isinstance(value, int) or value < minimum:
        raise ValueError(f"Listing {name} is missing or invalid; no partial list was accepted.")
    return value


def _car_ids(cars):
    if not isinstance(cars, list):
        raise ValueError("Listing cars must be an array; no partial list was accepted.")
    ids = []
    for car in cars:
        value = car.get("carInfo", {}).get("carId") if isinstance(car, dict) and isinstance(car.get("carInfo"), dict) else None
        if isinstance(value, bool) or not isinstance(value, (int, str)):
            raise ValueError("Listing carInfo.carId is missing or invalid; appointment IDs are not car IDs.")
        text = str(value)
        if not text.isascii() or not text.isdigit() or not 1 <= len(text) <= 20 or int(text) <= 0:
            raise ValueError("Listing carInfo.carId must be a positive integer.")
        ids.append(str(int(text)))
    return ids


def _check_envelope(value):
    if not isinstance(value, dict):
        raise ValueError("Unsupported listing response. Expected the source-defined listing object.")
    if value.get("success") is False or value.get("isSuccess") is False:
        raise ValueError("Listing API reported failure; no partial list was accepted.")
    if any(value.get(key) not in (None, "", False, [], {}) for key in ("error", "errors")):
        raise ValueError("Listing API returned an error; no partial list was accepted.")
    status = value.get("status")
    if (isinstance(status, (int, float)) and not isinstance(status, bool) and status >= 400) or (
            isinstance(status, str) and status.lower() in {"error", "failed", "failure"}):
        raise ValueError("Listing API reported an unsuccessful status.")
    if value.get("isListingRestricted") is True:
        raise ValueError("The listing is restricted for this account; a complete auction list cannot be confirmed.")


def parse_page(body, source, requested_page):
    _check_envelope(body)
    if source in {"live", "ocb"}:
        if type(body.get("status")) is not int or body["status"] != 200:
            raise ValueError("Catalog response did not confirm numeric status 200.")
        detail = body.get("detail")
        _check_envelope(detail)
        cars, present = [], False
        for group in ("filtered", "other"):
            block = detail.get(group)
            if block is None:
                continue
            if not isinstance(block, dict) or not isinstance(block.get("cars"), list):
                raise ValueError("Unsupported catalog car group; no partial list was accepted.")
            present = True
            cars.extend(block["cars"])
        if not present:
            raise ValueError("Catalog response has no supported cars array.")
        total = _integer(detail.get("total"), "total")
        page_size = _integer(detail.get("page_size"), "page_size", 1)
        if "isLastPage" in detail and not isinstance(detail["isLastPage"], bool):
            raise ValueError("Catalog isLastPage must be a boolean.")
        timestamp = _integer(detail.get("servedTimestamp"), "servedTimestamp")
        metadata = {"servedTimestamp": timestamp}
        if detail.get("auctionIdOffset") is not None:
            offset = detail["auctionIdOffset"]
            if isinstance(offset, bool) or not isinstance(offset, (str, int)):
                raise ValueError("Unsupported catalog auction ID offset.")
            metadata["auctionIdOffset"] = str(offset)
        return {"ids": _car_ids(cars), "total": total, "pageSize": page_size, "metadata": metadata}
    if source != "c2d":
        raise ValueError("Unknown listing source.")
    # The BFF mapping is configured remotely. Accept only one explicit envelope
    # containing the exact downstream SearchResponseV2 shape, never a recursive search.
    candidates = []
    for value in (body, body.get("detail"), body.get("data")):
        if isinstance(value, dict) and "cars" in value and "pagination" in value:
            candidates.append(value)
    if len(candidates) != 1:
        raise ValueError("Unsupported Touch & Buy listing response. Expected one cars/pagination object at root, detail, or data.")
    detail = candidates[0]
    _check_envelope(detail)
    if "tabName" in detail and (not isinstance(detail["tabName"], str) or detail["tabName"].lower() != "c2d"):
        raise ValueError("Touch & Buy listing returned a different or invalid tab name.")
    pagination = detail.get("pagination")
    if not isinstance(pagination, dict):
        raise ValueError("Touch & Buy pagination is missing.")
    current = _integer(pagination.get("currentPage"), "currentPage")
    page_size = _integer(pagination.get("pageSize"), "pageSize", 1)
    total = _integer(pagination.get("totalCount"), "totalCount")
    pages = _integer(pagination.get("totalPages"), "totalPages")
    if current != requested_page or pages != math.ceil(total / page_size):
        raise ValueError("Touch & Buy pagination is inconsistent; no partial list was accepted.")
    if pagination.get("nextCursor") not in (None, ""):
        raise ValueError("Unsupported Touch & Buy listing cursor; no partial list was accepted.")
    timestamp = _integer(detail.get("sessionTimestamp"), "sessionTimestamp")
    return {"ids": _car_ids(detail["cars"]), "total": total, "pageSize": page_size,
            "metadata": {"sessionTimestamp": timestamp}}
