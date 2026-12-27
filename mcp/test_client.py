"""Smoke test for the Paylane MCP server: spawns the server over stdio,
lists its tools, and calls the read-only tools (health, discover,
get_fees_quote, get_revenue) against the live worker. No writes, no funds.

Spawns the installed `paylane-mcp` console command when it sits next to
the running interpreter (venv install), else falls back to the source
checkout's server.py shim.

Run:  .venv/bin/python test_client.py
"""

import asyncio
import json
import os
import sys

from mcp import ClientSession, StdioServerParameters
from mcp.client.stdio import stdio_client

HERE = os.path.dirname(os.path.abspath(__file__))


def _text(result):
    return "".join(c.text for c in result.content if c.type == "text")


async def main():
    entry = os.path.join(os.path.dirname(sys.executable), "paylane-mcp")
    if os.path.exists(entry):
        command, args = entry, []
    else:
        command, args = sys.executable, [os.path.join(HERE, "server.py")]
    print("SPAWNING: %s %s" % (command, " ".join(args)))
    params = StdioServerParameters(
        command=command,
        args=args,
        env={**os.environ},
    )
    async with stdio_client(params) as (read, write):
        async with ClientSession(read, write) as session:
            await session.initialize()

            tools = await session.list_tools()
            names = [t.name for t in tools.tools]
            print("TOOLS (%d): %s" % (len(names), ", ".join(names)))

            health = await session.call_tool("health", {})
            print("\n== health ==\n" + _text(health))

            disc = await session.call_tool("discover", {})
            d = json.loads(_text(disc))
            print("\n== discover (key fields) ==")
            print(json.dumps({
                "name": d.get("name"), "version": d.get("version"),
                "configuredChainId": d.get("configuredChainId"),
                "configuredVault": d.get("configuredVault"),
                "token": d.get("token"), "feeTiers": d.get("feeTiers"),
                "endpoints": d.get("endpoints"),
            }, indent=2))

            quote = await session.call_tool(
                "get_fees_quote", {"amount": "1000000", "held": False})
            print("\n== get_fees_quote amount=1000000 (1 USDC, instant) ==\n"
                  + _text(quote))

            quote_held = await session.call_tool(
                "get_fees_quote", {"amount": "1000000", "held": True})
            print("\n== get_fees_quote amount=1000000 (1 USDC, held) ==\n"
                  + _text(quote_held))

            rev = await session.call_tool("get_revenue", {"range": "all"})
            print("\n== get_revenue range=all ==\n" + _text(rev))


if __name__ == "__main__":
    asyncio.run(main())
