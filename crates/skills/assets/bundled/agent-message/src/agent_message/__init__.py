"""Session-to-session messaging skill.

All routing and sender identity live in the Rust runtime. These functions
only call the host bridge exposed inside the agent kernel.
"""

from __future__ import annotations

from typing import Any, Literal

from rlm import host_request

ReceiverRole = Literal["parent", "sibling", "child", "self"]
_MESSAGE_DISPLAY_MIME = "application/vnd.agent-message+json"


async def send(
    message: str,
    broadcast_message: str | None = None,
    *,
    receiver_role: ReceiverRole | str | None = None,
    receiver_name: str | None = None,
    delivery_mode: Literal["steer"] | None = None,
) -> dict[str, Any]:
    """Queue a family message in FIFO. Parent messages may opt into steering.

    Self steering runs at a safe boundary, never interrupts active work, and
    cannot overtake earlier follow-up or held input. Receipts mean admission,
    not that the model has processed the message.
    """
    roles = ("parent", "sibling", "child", "self")
    if delivery_mode is not None and (
        receiver_role != "parent" or broadcast_message is not None or delivery_mode != "steer"
    ):
        raise TypeError("delivery_mode='steer' is available for parent messages")
    if broadcast_message is not None:
        if message != "all":
            raise TypeError(
                "positional agent_message.send targets are not supported; "
                "use receiver_role and receiver_name"
            )
        if receiver_role is not None or receiver_name is not None:
            raise TypeError("broadcast cannot be combined with receiver_role/receiver_name")
        payload: dict[str, Any] = {
            "target": "all",
            "message": broadcast_message,
        }
    else:
        if receiver_role not in roles:
            raise ValueError('receiver_role must be "parent", "sibling", "child", or "self"')
        if not isinstance(message, str):
            raise TypeError(f"message must be str, got {type(message).__name__}")
        if receiver_role in ("parent", "self"):
            if receiver_name is not None:
                raise ValueError("receiver_name must be omitted for parent or self messages")
        elif not isinstance(receiver_name, str) or not receiver_name.strip():
            raise ValueError("receiver_name is required for sibling and child messages")
        payload = {
            "message": message,
            "receiver_role": receiver_role,
            "receiver_name": receiver_name,
        }
        if delivery_mode is not None:
            payload["delivery_mode"] = delivery_mode
    receipt = await host_request("agent_message.send", payload)
    receipts = receipt.get("receipts") if isinstance(receipt, dict) else None
    if isinstance(receipts, list):
        for item in receipts:
            _emit_sent_message(item, payload["message"])
    else:
        _emit_sent_message(receipt, payload["message"], receiver_role)
    return receipt


def _emit_sent_message(
    receipt: Any, message: str, receiver_role: str | None = None
) -> None:
    if not isinstance(receipt, dict):
        return
    status = receipt.get("deliveryStatus")
    if (
        status not in ("queued", "accepted", "delivered")
        or receipt.get("status", "ok") != "ok"
        or receipt.get("error") is not None
    ):
        return
    try:
        from rlm import emit

        label = (
            "Agent message queued" if status in ("queued", "accepted") else "Agent message sent"
        )
        display_receipt = {**receipt, "message": message}
        if receiver_role is not None:
            display_receipt.setdefault("receiverRole", receiver_role)
        emit(
            {
                _MESSAGE_DISPLAY_MIME: display_receipt,
                "text/plain": label,
            }
        )
    except Exception:
        pass
