"""Small Chat Completions adapter. Only the final assistant message crosses this boundary."""
import json
import math
import re


def payload(model, instructions, parts, schema):
    if schema is not None:
        instructions += "\n只返回符合以下 JSON Schema 的 JSON 对象，不要解释或添加代码围栏。\n"
        instructions += json.dumps(schema, ensure_ascii=False, separators=(",", ":"))
    text = parts[0]["text"]
    content = text
    if len(parts) > 1:
        content = [{"type": "text", "text": text}]
        for image in parts[1:]:
            content.append({"type": "image_url", "image_url": {"url": image["image_url"]}})
    return {"model": model, "messages": [{"role": "system", "content": instructions},
                                         {"role": "user", "content": content}]}


def matches(value, schema):
    """Validate the subset used by the tutor, including nested batch items."""
    kind = schema["type"]
    if kind == "object":
        props = schema["properties"]
        return (isinstance(value, dict) and set(schema["required"]) <= value.keys() <= props.keys()
                and all(matches(item, props[field]) for field, item in value.items()))
    if kind == "array":
        return isinstance(value, list) and all(matches(item, schema["items"]) for item in value)
    if kind == "string":
        return isinstance(value, str) and ("enum" not in schema or value in schema["enum"])
    if kind == "number":
        return type(value) in (int, float) and math.isfinite(value)
    if kind == "integer":
        return type(value) is int and ("enum" not in schema or value in schema["enum"])
    return kind == "boolean" and isinstance(value, bool)


def answer(response, schema):
    if not isinstance(response, dict) or response.get("error"):
        raise ValueError()
    choice = response["choices"][0]
    message = choice["message"]
    if (choice.get("finish_reason") not in (None, "stop") or message.get("role") != "assistant"
            or message.get("refusal") or not isinstance(message.get("content"), str)):
        raise ValueError()
    text = message["content"].strip()
    if not text:
        raise ValueError()
    if schema is not None:
        fenced = re.fullmatch(r"\x60{3}(?:json)?\s*(.*?)\s*\x60{3}", text, re.DOTALL | re.IGNORECASE)
        value = json.loads(fenced[1] if fenced else text)
        if not matches(value, schema):
            raise ValueError()
        text = json.dumps(value, ensure_ascii=False, allow_nan=False)
    text.encode("utf-8")
    return text
