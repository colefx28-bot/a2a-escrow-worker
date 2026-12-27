"""Run the Paylane MCP server from a source checkout (no install needed).

The implementation lives in src/paylane_mcp/server.py — this shim only puts
src/ on sys.path so `python server.py` keeps working from the repo. The
installed package provides the `paylane-mcp` console command instead
(`pip install paylane-mcp`, then `paylane-mcp`).
"""

import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), "src"))

from paylane_mcp.server import main, mcp  # noqa: E402,F401

if __name__ == "__main__":
    main()
