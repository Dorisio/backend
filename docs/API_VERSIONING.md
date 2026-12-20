# API Versioning & Migration Guide

Dorisio API supports explicit version negotiation, response version metadata,
and structured deprecation warnings so clients can migrate safely across
breaking changes.

## Supported Versions

| Version | Status     | Notes                                      |
| ------- | ---------- | ------------------------------------------ |
| `v2`    | Current    | Default version for new integrations       |
| `v1`    | Deprecated | Supported with deprecation warning headers |

## Version Negotiation

The API resolves the target version for each request in the following order:

1. **URL path prefix:** `/api/v1/...` or `/api/v2/...`
2. **`API-Version` header:** `API-Version: v2` (or `2`, `v1`, `1`)
3. **`Accept` vendor media type:** `Accept: application/vnd.dorisio.v2+json`
4. **Default:** `v2` when no version is specified

Requests specifying an unsupported `API-Version` header receive `400 Bad Request`
with `supportedVersions` in `error.details`.

## Response Headers

Every response includes:

- `X-API-Version`: Resolved version handling the request (e.g. `v2` or `v1`).

Deprecated API versions (`v1`) also include:

- `X-API-Version-Deprecated: true`
- `X-API-Migration-Guide`: URL to this migration guide
- `Deprecation: true`
- `Link: <https://github.com/Dorisio/backend/blob/main/docs/API_VERSIONING.md>; rel="deprecation"`
- `Warning: 299 - "API version v1 is deprecated. Please migrate to v2. See ..."`

## Response Body Metadata

All JSON responses include a `meta` object:

```json
{
  "success": true,
  "data": {},
  "meta": {
    "apiVersion": "v2"
  },
  "timestamp": "2026-12-18T11:00:00.000Z"
}
```

For deprecated versions (`v1`), `meta` also includes `deprecated: true`,
`migrationGuideUrl`, and `warning`.

## Migrating from `v1` to `v2`

1. Update client base paths from `/api/v1/` to `/api/v2/` or send
   `API-Version: v2` (or `Accept: application/vnd.dorisio.v2+json`).
2. Verify that your client reads `X-API-Version` and logs any
   `X-API-Version-Deprecated` / `Warning` headers in staging.
3. Confirm error handling uses the standardized `{ success: false, error: { code, message, details? }, meta, timestamp }` envelope.
