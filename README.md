# Signal Chart

Responsive manual signal sender: Pair -> Short/Long/Close -> Leverage.
Payload: {pair, side, leverage, target_leverage}. No source field.
Webhook URL and PIN are stored only in the browser (localStorage), never in this repo.
HTTP 200 = accepted, not filled. Verify in IQ.
