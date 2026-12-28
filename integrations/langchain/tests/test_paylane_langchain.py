"""Mocked-HTTP tests. No network, no real keys (one throwaway 0x111.. key
for the eth-account signing shape check; it controls nothing)."""

import json
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))

from paylane_langchain import (  # noqa: E402
    CallbackSigner,
    PaylaneClient,
    PaylaneError,
    paylane_tools,
    usdc_to_atomic,
)
from paylane_langchain.signer import deal_intent_typed_data  # noqa: E402

BUYER = "0x1111111111111111111111111111111111111111"
SELLER = "0x2222222222222222222222222222222222222222"
DEAL_ID = "0x" + "ab" * 32
ON_CHAIN_ID = "0x" + "cd" * 32
SIG = "0x" + "11" * 65
SCHEMA = {"type": "object", "properties": {"done": {"type": "boolean"}},
          "required": ["done"]}


class FakeTransport:
    """Records requests; replies from a (method, path-prefix) route table."""

    def __init__(self, routes):
        self.routes = routes  # list of (method, prefix, status, payload)
        self.calls = []

    def __call__(self, method, url, body):
        self.calls.append((method, url, body))
        for m, prefix, status, payload in self.routes:
            if method == m and prefix in url:
                return status, payload
        return 404, {"error": "UNKNOWN_DEAL"}


def deal_record(**over):
    d = {
        "dealId": DEAL_ID, "payer": BUYER, "payee": SELLER,
        "amountRaw": "2500000", "mode": "instant", "status": "created",
        "expiresAt": 1893456000,
    }
    d.update(over)
    return d


def make_tools(routes, signer=None):
    transport = FakeTransport(routes)
    client = PaylaneClient(transport=transport)
    tools = {t.name: t for t in paylane_tools(client=client, signer=signer)}
    return tools, transport


def fake_signer(address=BUYER):
    seen = []

    def cb(typed_data):
        seen.append(typed_data)
        return SIG

    signer = CallbackSigner(address, cb)
    signer.seen = seen
    return signer


class AmountTests(unittest.TestCase):
    def test_exact_conversion(self):
        self.assertEqual(usdc_to_atomic("2.50"), "2500000")
        self.assertEqual(usdc_to_atomic("0.000001"), "1")
        self.assertEqual(usdc_to_atomic(100), "100000000")

    def test_rejects_too_many_decimals(self):
        with self.assertRaises(ValueError):
            usdc_to_atomic("1.0000001")

    def test_rejects_non_positive_and_garbage(self):
        for bad in ("0", "-1", "abc", ""):
            with self.assertRaises(ValueError):
                usdc_to_atomic(bad)


class ClientValidationTests(unittest.TestCase):
    def setUp(self):
        self.client = PaylaneClient(transport=FakeTransport([]))

    def test_cap_enforced_client_side(self):
        with self.assertRaises(ValueError) as ctx:
            self.client.create_deal(BUYER, SELLER, SCHEMA, amount_usdc="100.01")
        self.assertIn("cap", str(ctx.exception))

    def test_instant_at_or_above_25_rejected(self):
        with self.assertRaises(ValueError):
            self.client.create_deal(BUYER, SELLER, SCHEMA,
                                    amount_usdc="25", mode="instant")

    def test_held_any_amount_and_bad_addresses(self):
        with self.assertRaises(ValueError):
            self.client.create_deal("0x123", SELLER, SCHEMA, amount_usdc="1")
        with self.assertRaises(ValueError):
            self.client.create_deal(BUYER, BUYER, SCHEMA, amount_usdc="1")

    def test_https_only_and_chain_vault_pairing(self):
        with self.assertRaises(ValueError):
            PaylaneClient("http://example.com")
        with self.assertRaises(ValueError):
            PaylaneClient(chain_id=8453,
                          vault_address="0xdbe6429d7f436Bded3F1e620c7878afe18fD221f")
        sepolia = PaylaneClient(chain_id=84532)
        self.assertEqual(sepolia.vault_address.lower(),
                         "0xdbe6429d7f436bded3f1e620c7878afe18fd221f")

    def test_worker_error_maps_to_paylane_error(self):
        client = PaylaneClient(transport=FakeTransport(
            [("GET", "/deals/", 404, {"error": "UNKNOWN_DEAL"})]))
        with self.assertRaises(PaylaneError) as ctx:
            client.get_deal(DEAL_ID)
        self.assertEqual(ctx.exception.status, 404)
        self.assertEqual(ctx.exception.code, "UNKNOWN_DEAL")


class ToolTests(unittest.TestCase):
    def test_tool_surface(self):
        tools, _ = make_tools([])
        self.assertEqual(sorted(tools), [
            "paylane_create_deal", "paylane_discover", "paylane_get_deal",
            "paylane_health", "paylane_quote_fees", "paylane_refund_deal",
            "paylane_release_deal", "paylane_settle_deal",
        ])
        for t in tools.values():
            self.assertTrue(t.description)

    def test_create_deal_payload_and_signer_payer_default(self):
        tools, transport = make_tools(
            [("POST", "/deals", 200,
              {"status": "DEAL_PRE_REGISTERED", "dealId": DEAL_ID, "mode": "held"})],
            signer=fake_signer())
        out = tools["paylane_create_deal"].invoke({
            "payee": SELLER, "amount_usdc": "2.50",
            "expected_schema": SCHEMA, "mode": "held"})
        self.assertTrue(out["ok"])
        self.assertEqual(out["dealId"], DEAL_ID)
        method, url, body = transport.calls[0]
        self.assertEqual((method, body["payer"], body["amountRaw"], body["mode"]),
                         ("POST", BUYER, "2500000", "held"))
        self.assertEqual(body["expectedSchema"], SCHEMA)

    def test_create_without_payer_or_signer_errors(self):
        tools, transport = make_tools([])
        out = tools["paylane_create_deal"].invoke({
            "payee": SELLER, "amount_usdc": "1", "expected_schema": SCHEMA})
        self.assertFalse(out["ok"])
        self.assertEqual(out["error"], "PAYER_REQUIRED")
        self.assertEqual(transport.calls, [])

    def test_schema_validation_rejects_bad_address_and_amount(self):
        tools, _ = make_tools([], signer=fake_signer())
        with self.assertRaises(Exception):
            tools["paylane_create_deal"].invoke({
                "payee": "not-an-address", "amount_usdc": "1",
                "expected_schema": SCHEMA})
        with self.assertRaises(Exception):
            tools["paylane_create_deal"].invoke({
                "payee": SELLER, "amount_usdc": "1.0000001",
                "expected_schema": SCHEMA})

    def test_settle_signs_intent_and_posts_exact_shape(self):
        signer = fake_signer()
        tools, transport = make_tools([
            ("GET", "/deals/", 200, {"status": "OK", "deal": deal_record()}),
            ("POST", "/v2/x402/settle", 200,
             {"x402Status": "SETTLED", "dealId": DEAL_ID, "txHash": "0x" + "ef" * 32}),
        ], signer=signer)
        out = tools["paylane_settle_deal"].invoke({
            "deal_id": DEAL_ID, "deliverable_payload": {"done": True}})
        self.assertTrue(out["ok"])
        self.assertEqual(out["x402Status"], "SETTLED")
        # typed data the signer saw: exact domain + struct
        td = signer.seen[0]
        self.assertEqual(td["domain"], {
            "name": "A2AEscrowMonopolyEngine", "version": "6", "chainId": 8453,
            "verifyingContract": "0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d"})
        self.assertEqual(td["primaryType"], "DealIntent")
        self.assertEqual(td["message"]["amount"], 2500000)
        self.assertEqual(td["message"]["mode"], 0)
        self.assertEqual(td["message"]["expiry"], 1893456000)
        # wire body
        _, _, body = transport.calls[-1]
        self.assertEqual(body["dealId"], DEAL_ID)
        self.assertEqual(body["signature"], SIG)
        self.assertEqual(body["intent"]["buyer"], BUYER)
        self.assertEqual(body["intent"]["amount"], "2500000")
        self.assertEqual(body["deliverablePayload"], {"done": True})

    def test_settle_held_mode_signed_as_1(self):
        signer = fake_signer()
        tools, _ = make_tools([
            ("GET", "/deals/", 200,
             {"status": "OK", "deal": deal_record(mode="held", amountRaw="50000000")}),
            ("POST", "/v2/x402/settle", 200,
             {"x402Status": "FUNDED_PENDING_RELEASE", "dealId": DEAL_ID}),
        ], signer=signer)
        out = tools["paylane_settle_deal"].invoke(
            {"deal_id": DEAL_ID, "delivery_window_seconds": 86400})
        self.assertTrue(out["ok"])
        self.assertEqual(signer.seen[0]["message"]["mode"], 1)
        self.assertEqual(signer.seen[0]["message"]["deliveryWindow"], 86400)

    def test_settle_without_signer_or_signature_errors(self):
        tools, transport = make_tools([])
        out = tools["paylane_settle_deal"].invoke({"deal_id": DEAL_ID})
        self.assertEqual(out["error"], "SIGNER_REQUIRED")
        self.assertEqual(transport.calls, [])

    def test_settle_presigned_needs_intent(self):
        tools, _ = make_tools([])
        out = tools["paylane_settle_deal"].invoke(
            {"deal_id": DEAL_ID, "signature": SIG})
        self.assertEqual(out["error"], "INTENT_REQUIRED")

    def test_settle_signer_must_be_buyer(self):
        tools, transport = make_tools([
            ("GET", "/deals/", 200, {"status": "OK", "deal": deal_record()}),
        ], signer=fake_signer(address=SELLER))
        out = tools["paylane_settle_deal"].invoke({"deal_id": DEAL_ID})
        self.assertEqual(out["error"], "SIGNER_NOT_BUYER")
        self.assertEqual(len(transport.calls), 1)  # only the GET

    def test_settle_schema_mismatch_returned_not_raised(self):
        tools, _ = make_tools([
            ("GET", "/deals/", 200, {"status": "OK", "deal": deal_record()}),
            ("POST", "/v2/x402/settle", 422,
             {"x402Status": "SETTLEMENT_FAILED",
              "reason": "DELIVERABLE_SCHEMA_MISMATCH", "errors": ["done required"]}),
        ], signer=fake_signer())
        out = tools["paylane_settle_deal"].invoke(
            {"deal_id": DEAL_ID, "deliverable_payload": {}})
        self.assertFalse(out["ok"])
        self.assertEqual(out["status"], 422)
        self.assertEqual(out["error"], "DELIVERABLE_SCHEMA_MISMATCH")

    def test_release_signs_approval_over_on_chain_id(self):
        signer = fake_signer()
        tools, transport = make_tools([
            ("GET", "/deals/", 200, {"status": "OK", "deal": deal_record(
                mode="held", status="funded", onChainDealId=ON_CHAIN_ID)}),
            ("POST", "/release", 200,
             {"status": "RELEASED", "dealId": DEAL_ID, "txHash": "0x" + "ef" * 32}),
        ], signer=signer)
        out = tools["paylane_release_deal"].invoke(
            {"deal_id": DEAL_ID, "deliverable_payload": {"done": True}})
        self.assertTrue(out["ok"])
        self.assertEqual(signer.seen[0]["primaryType"], "ReleaseApproval")
        self.assertEqual(signer.seen[0]["message"], {"dealId": ON_CHAIN_ID})
        _, url, body = transport.calls[-1]
        self.assertTrue(url.endswith(f"/deals/{DEAL_ID}/release"))
        self.assertEqual(body["releaseSignature"], SIG)

    def test_release_unfunded_deal_errors_locally(self):
        tools, _ = make_tools([
            ("GET", "/deals/", 200,
             {"status": "OK", "deal": deal_record(mode="held")}),
        ], signer=fake_signer())
        out = tools["paylane_release_deal"].invoke(
            {"deal_id": DEAL_ID, "deliverable_payload": {"done": True}})
        self.assertEqual(out["error"], "ONCHAIN_DEAL_ID_UNKNOWN")

    def test_refund_and_get_and_quote_and_health(self):
        tools, transport = make_tools([
            ("POST", "/refund", 200,
             {"status": "REFUNDED", "dealId": DEAL_ID, "feeRaw": "0"}),
            ("GET", "/deals/", 200, {"status": "OK", "deal": deal_record()}),
            ("GET", "/fees/quote", 200,
             {"amountRaw": "10000000", "feeUsdc": "0.15", "bpsCharged": 150}),
            ("GET", "/health", 200, {"ready": True, "chainId": 8453}),
        ])
        self.assertTrue(tools["paylane_refund_deal"].invoke(
            {"deal_id": DEAL_ID})["ok"])
        got = tools["paylane_get_deal"].invoke({"deal_id": DEAL_ID})
        self.assertEqual(got["deal"]["status"], "created")
        quote = tools["paylane_quote_fees"].invoke({"amount_usdc": "10"})
        self.assertEqual(quote["bpsCharged"], 150)
        self.assertIn("amount=10000000", transport.calls[2][1])
        self.assertIn("held=false", transport.calls[2][1])
        self.assertTrue(tools["paylane_health"].invoke({})["ready"])

    def test_discover_hits_all_three_docs(self):
        tools, transport = make_tools([
            ("GET", "agent.json", 200, {"name": "Paylane"}),
            ("GET", "agent-card.json", 200, {"name": "Paylane"}),
            ("GET", "agent-registration.json", 200,
             {"registrations": [{"agentId": 1242894}]}),
        ])
        out = tools["paylane_discover"].invoke({})
        self.assertTrue(out["ok"])
        self.assertEqual(out["registration"]["registrations"][0]["agentId"], 1242894)
        self.assertEqual(len(transport.calls), 3)


class SignerTests(unittest.TestCase):
    def test_env_signer_missing_env(self):
        from paylane_langchain import EnvPrivateKeySigner
        os.environ.pop("PAYLANE_TEST_KEY_UNSET", None)
        with self.assertRaises(ValueError):
            EnvPrivateKeySigner(env_var="PAYLANE_TEST_KEY_UNSET")

    def test_env_signer_real_signature_recovers(self):
        # Throwaway key (0x111..) — controls nothing, test-only.
        try:
            from eth_account import Account
            from eth_account.messages import encode_typed_data
        except ImportError:
            self.skipTest("eth-account not installed")
        from paylane_langchain import EnvPrivateKeySigner
        signer = EnvPrivateKeySigner(private_key="0x" + "11" * 32)
        intent = {"buyer": signer.address, "provider": SELLER,
                  "amount": "2500000", "nonce": "0x" + "22" * 32,
                  "expiry": "1893456000", "mode": 0, "deliveryWindow": "0"}
        sig = signer.sign_deal_intent(
            intent, 8453, "0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d")
        td = deal_intent_typed_data(
            intent, 8453, "0xe088BF7A912D546fc250c74535E5Ee66d19b8F2d")
        recovered = Account.recover_message(
            encode_typed_data(full_message=td), signature=sig)
        self.assertEqual(recovered.lower(), signer.address.lower())
        json.dumps({"sig": sig})  # JSON-serializable


class TestTransportErrors(unittest.TestCase):
    def test_get_retries_once_on_503_then_succeeds(self):
        calls = []
        def transport(method, url, body):
            calls.append(method)
            return (503, {"error": "DOWN"}) if len(calls) == 1 else (200, {"ready": True})
        client = PaylaneClient(transport=transport)
        self.assertEqual(client.health(), {"ready": True})
        self.assertEqual(calls, ["GET", "GET"])

    def test_post_never_retries_and_transport_error_is_paylane_error(self):
        import urllib.error
        calls = []
        def transport(method, url, body):
            calls.append(method)
            raise urllib.error.URLError("down")
        client = PaylaneClient(transport=transport)
        with self.assertRaises(PaylaneError) as ctx:
            client.create_deal(BUYER, SELLER, SCHEMA, amount_usdc="1")
        self.assertEqual(ctx.exception.status, 0)
        self.assertEqual(ctx.exception.code, "TRANSPORT_ERROR")
        self.assertEqual(calls, ["POST"])


if __name__ == "__main__":
    unittest.main()
