# Payment fees

The API estimates the Stellar network fee with `Horizon.fetchBaseFee()` at
request time. The fee is the current base fee multiplied by the number of
operations in the payment transaction, converted from stroops to XLM.

Payment creation and preview responses expose:

- `fee`: the estimated XLM network fee.
- `totalAmount`: the submitted payment amount plus `fee`.

The estimate is used for display only. The submission worker fetches the
current base fee again when it builds the signed transaction, so the actual
network fee remains authoritative.
