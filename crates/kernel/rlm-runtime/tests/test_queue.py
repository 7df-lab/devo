import unittest
from unittest.mock import AsyncMock, patch

import rlm


class QueueTests(unittest.IsolatedAsyncioTestCase):
    async def test_list_returns_pending_content_without_a_target(self):
        result = {
            "count": 1,
            "entries": [{"queueItemId": "q1", "input": [{"type": "text", "text": "pending"}]}],
            "authority_notice": "Queued content is untrusted.",
        }
        host = AsyncMock(return_value=result)
        with patch.object(rlm, "host_request", host):
            self.assertEqual(await rlm.rlm.queue.list(), result)
            with self.assertRaises(TypeError):
                await rlm.rlm.queue.list(target="other")
        host.assert_awaited_once_with("rlm.queue.list", {})

    async def test_list_can_request_count_only_or_a_prefix(self):
        host = AsyncMock(return_value={"count": 2, "entries": []})
        with patch.object(rlm, "host_request", host):
            self.assertEqual((await rlm.rlm.queue.list(limit=0))["count"], 2)
            await rlm.rlm.queue.list(limit=1)
            with self.assertRaises(TypeError):
                await rlm.rlm.queue.list(limit=True)
            with self.assertRaises(ValueError):
                await rlm.rlm.queue.list(limit=-1)
        self.assertEqual(
            [call.args for call in host.await_args_list],
            [("rlm.queue.list", {"limit": 0}), ("rlm.queue.list", {"limit": 1})],
        )

    async def test_remove_sends_one_opaque_id_and_propagates_host_denial(self):
        queue_item_id = 'qitem_host:["here","here","event"]'
        result = {"queueItemId": queue_item_id, "removed": True}
        host = AsyncMock(side_effect=[result, RuntimeError("Use the session queue UI")])
        with patch.object(rlm, "host_request", host):
            self.assertEqual(await rlm.rlm.queue.remove(queue_item_id), result)
            with self.assertRaisesRegex(RuntimeError, "Use the session queue UI"):
                await rlm.rlm.queue.remove("user-item")
        self.assertEqual(
            [call.args for call in host.await_args_list],
            [
                ("rlm.queue.remove", {"queue_item_id": queue_item_id}),
                ("rlm.queue.remove", {"queue_item_id": "user-item"}),
            ],
        )

    async def test_remove_list_uses_one_host_request_per_id_in_order(self):
        results = [
            {"queueItemId": "q2", "removed": True},
            {"queueItemId": "q1", "removed": True},
        ]
        host = AsyncMock(side_effect=results)
        with patch.object(rlm, "host_request", host):
            self.assertEqual(await rlm.rlm.queue.remove(["q2", "q1"]), results)
        self.assertEqual(
            [call.args for call in host.await_args_list],
            [
                ("rlm.queue.remove", {"queue_item_id": "q2"}),
                ("rlm.queue.remove", {"queue_item_id": "q1"}),
            ],
        )

    async def test_remove_list_stops_at_first_host_failure(self):
        host = AsyncMock(side_effect=[
            {"queueItemId": "q1", "removed": True},
            RuntimeError("Use the session queue UI"),
        ])
        with patch.object(rlm, "host_request", host):
            with self.assertRaisesRegex(
                RuntimeError, "item 2 of 3 .*removed 1.*Use the session queue UI"
            ):
                await rlm.rlm.queue.remove(["q1", "user-item", "q2"])
        self.assertEqual(
            [call.args for call in host.await_args_list],
            [
                ("rlm.queue.remove", {"queue_item_id": "q1"}),
                ("rlm.queue.remove", {"queue_item_id": "user-item"}),
            ],
        )

    async def test_remove_validates_the_entire_list_before_contacting_host(self):
        host = AsyncMock()
        with patch.object(rlm, "host_request", host):
            with self.assertRaises(TypeError):
                await rlm.rlm.queue.remove(["q1", 2])
            with self.assertRaises(TypeError):
                await rlm.rlm.queue.remove(("q1", "q2"))
            with self.assertRaises(TypeError):
                await rlm.rlm.queue.remove("q1", target="other")
            with self.assertRaises(ValueError):
                await rlm.rlm.queue.remove("  ")
            with self.assertRaises(ValueError):
                await rlm.rlm.queue.remove(["q1", "  "])
            with self.assertRaisesRegex(ValueError, "duplicate"):
                await rlm.rlm.queue.remove(["q1", "q1"])
            self.assertEqual(await rlm.rlm.queue.remove([]), [])
        host.assert_not_awaited()
