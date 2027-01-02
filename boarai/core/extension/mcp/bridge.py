"""Convert MCP operations to approval-gated, provider-visible BoarAI tools."""

from __future__ import annotations

import asyncio
import base64
from copy import deepcopy
import hashlib
import json
import re
from typing import Any

from .client import MCPClient, MCPClientError


def tool_id(server_name: str, name: str) -> str:
    original = f"mcp_{server_name}_{name}"
    clean = re.sub(r"[^A-Za-z0-9_-]", "_", original)
    if clean == original and len(clean) <= 64:
        return clean
    return clean[:51] + "_" + hashlib.sha256(original.encode()).hexdigest()[:12]


def definition(name: str, tool: dict, tool_timeout: float):
    from ..tool import ToolDefinition, ToolParameter

    schema = deepcopy(tool.get("inputSchema", {"type": "object", "properties": {}}))
    if not isinstance(schema, dict) or schema.get("type", "object") != "object":
        raise ValueError("invalid inputSchema")
    schema.setdefault("type", "object")
    properties, required = schema.get("properties", {}), schema.get("required", [])
    if not isinstance(properties, dict) or not isinstance(required, list):
        raise ValueError("invalid properties or required")
    params = []
    for key, spec in properties.items():
        if not isinstance(spec, dict):
            continue
        params.append(ToolParameter(
            name=key, type=str(spec.get("type", "string")),
            description=str(spec.get("description", "")), required=key in required,
            default=spec.get("default"), enum=spec.get("enum"), schema=spec,
        ))
    return ToolDefinition(
        name=name, description=str(tool.get("description") or f"MCP tool {name}")[:2048],
        input_schema=schema, parameters=params, suggested_category="dangerous",
        security_profile="none", timeout=tool_timeout, retry_count=0,
    )


async def _image(ctx: Any, block: dict, source: str) -> dict:
    """Pass pixels to the active run only. Keep base64 out of history and logs."""
    from boarai.core.session.attachments import (
        MAX_IMAGE_BYTES, image_exceeds_limits, parse_image_dimensions,
    )

    data, mime = block.get("data"), block.get("mimeType")
    info = {"type": "image", "mimeType": mime, "delivery": "metadata only"}
    if (mime not in ("image/png", "image/jpeg", "image/gif", "image/webp")
            or not isinstance(data, str) or len(data) > 4 * ((MAX_IMAGE_BYTES + 2) // 3)):
        info["delivery"] = "unsupported or oversized image"
        return info
    try:
        raw = await asyncio.to_thread(base64.b64decode, data, validate=True)
    except (ValueError, TypeError):
        info["delivery"] = "invalid image data"
        return info
    dimensions = parse_image_dimensions(raw[:4096])
    if not dimensions or image_exceeds_limits(dimensions) or len(raw) > MAX_IMAGE_BYTES:
        info["delivery"] = "invalid or oversized image"
        return info
    info.update(width=dimensions[0], height=dimensions[1])
    if not getattr(ctx, "run_id", None):
        return info

    from boarai.core.session.run.model_resolver import (
        ImageRoute, get_vision_capability, route_for_model,
    )
    from boarai.core.session.run_manager import get_run_manager

    run = get_run_manager().get_run_object(ctx.run_id)
    if not run or getattr(run, "_vision_pixels_refused", False):
        return info
    route = route_for_model(getattr(run, "model", None))
    if route == ImageRoute.NATIVE:
        # A fresh capture supersedes the previous image from the same tool.
        queue = run._pending_wire_images
        queue[:] = [q for q in queue if q.get("_src") != source]
        queue.append({
            "role": "user", "_src": source,
            "content": [
                {"type": "text", "text": f"[Image returned by {source}]"},
                {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{data}"}},
            ],
        })
        del queue[:-3]
        info["delivery"] = "attached to this run"
    elif route == ImageRoute.SIDECAR:
        from boarai.core.session.run.vision_sidecar import describe_image_bytes

        slot = get_vision_capability()
        if slot:
            text = await describe_image_bytes(raw, mime, f"{slot[0]}/{slot[1]}")
            if text:
                info.update(description=text, delivery="vision description")
    return info


async def format_result(ctx: Any, result: dict, source: str) -> dict:
    text = result.get("content", "")
    structured = result.get("structuredContent")
    if result.get("is_error"):
        return {"error": text or (json.dumps(structured, ensure_ascii=False)
                                  if structured is not None else "MCP tool error")}
    out = {"result": text}
    if structured is not None:
        if text:
            out["structuredContent"] = structured
        else:
            out["result"] = structured
    blocks = []
    for i, block in enumerate(result.get("blocks", [])):
        kind = block.get("type")
        if kind == "image":
            blocks.append(await _image(ctx, block, f"{source}#{i + 1}"))
        elif kind == "resource" and isinstance(block.get("resource"), dict):
            resource = block["resource"]
            if str(resource.get("mimeType", "")).startswith("image/") and "blob" in resource:
                blocks.append(await _image(ctx, {**resource, "data": resource["blob"]},
                                           f"{source}#{i + 1}"))
            else:
                blocks.append({"type": kind, "resource": {
                    k: v for k, v in resource.items() if k != "blob"
                }, "binary": "blob" in resource})
        else:
            # The protocol client exposes original binary blocks. Chat receives
            # metadata only for formats its model pipeline cannot consume.
            blocks.append({k: v for k, v in block.items() if k not in ("data", "blob")})
    if blocks:
        out["blocks"] = blocks
    return out


def handler(client: MCPClient, tool_name: str, source: str, operation: str = ""):
    async def call(ctx, /, **kwargs):
        try:
            if not operation:
                return await format_result(ctx, await client.call_tool(tool_name, kwargs), source)
            if operation == "resources/list":
                return {"result": await client.list_resources()}
            if operation == "resources/templates/list":
                return {"result": await client.list_resource_templates()}
            if operation == "resources/read":
                reply = await client.read_resource(kwargs["uri"])
                blocks = [{"type": "resource", "resource": r} for r in reply["contents"]]
                return await format_result(ctx, {"blocks": blocks}, source)
            if operation == "prompts/list":
                return {"result": await client.list_prompts()}
            if operation == "prompts/get":
                reply = await client.get_prompt(kwargs["name"], kwargs.get("arguments"))
                # Keep server prompts as untrusted tool data, never system instructions.
                messages = []
                for i, msg in enumerate(reply.get("messages", [])):
                    block = msg.get("content", {})
                    messages.append({"role": msg.get("role"), **await format_result(
                        ctx, {"blocks": [block]}, f"{source}:{i}",
                    )})
                return {"result": messages}
            raise MCPClientError("Unsupported MCP operation")
        except (MCPClientError, ValueError, KeyError, TypeError) as error:
            return {"error": f"MCP {tool_name}: {error}"}

    return call


def extra_operations(capabilities: dict):
    """Expose only the optional APIs declared by this server."""
    def spec(operation, description, properties=None, required=None):
        return {
            "name": operation.replace("/", "_"), "description": description,
            "inputSchema": {"type": "object", "properties": properties or {},
                            "required": required or [], "additionalProperties": False},
        }, operation

    if "resources" in capabilities:
        yield spec("resources/list", "List resources on this MCP server.")
        yield spec("resources/templates/list", "List resource URI templates on this MCP server.")
        yield spec("resources/read", "Read an MCP resource by URI.", {"uri": {"type": "string"}}, ["uri"])
    if "prompts" in capabilities:
        yield spec("prompts/list", "List prompt templates on this MCP server.")
        yield spec("prompts/get", "Fetch a prompt template as data.", {
            "name": {"type": "string"},
            "arguments": {"type": "object", "additionalProperties": {"type": "string"}},
        }, ["name"])
