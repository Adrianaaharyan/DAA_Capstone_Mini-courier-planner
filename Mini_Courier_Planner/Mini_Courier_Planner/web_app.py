"""Mini-Courier Planner: web frontend server.

Serves the browser UI in ./frontend and exposes a small JSON API that calls
the same algorithm modules used by the terminal application (main.py).
Uses only the Python standard library, so no extra installs are needed.

Run:  py web_app.py      (Windows)
      python3 web_app.py (macOS / Linux)
Then open http://127.0.0.1:8000 in a browser (it opens automatically).
"""
import csv
import json
import math
import sys
import threading
import time
import webbrowser
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

from algorithms.sorting import insertion_sort_parcels, bubble_sort_parcels
from algorithms.knapsack import solve_knapsack
from algorithms.dijkstra import dijkstra, reconstruct_path, all_pairs_shortest_paths, validate_graph
from algorithms.tsp import nearest_neighbor_tsp

BASE_DIR = Path(__file__).resolve().parent
FRONTEND_DIR = BASE_DIR / "frontend"
PARCEL_FILE = BASE_DIR / "data" / "parcels.json"
LOCATION_FILE = BASE_DIR / "data" / "locations.json"
RESULTS_CSV = BASE_DIR / "results" / "performance_results.csv"

HOST = "127.0.0.1"
PORT = 8000

CONTENT_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
}


# ---------------------------------------------------------------- helpers

def json_safe(value):
    """Replace infinity (unreachable distances) with None so JSON stays valid."""
    if isinstance(value, float) and math.isinf(value):
        return None
    if isinstance(value, dict):
        return {k: json_safe(v) for k, v in value.items()}
    if isinstance(value, list):
        return [json_safe(v) for v in value]
    return value


def timed(function, *args):
    """Run a function once and return (result, elapsed milliseconds)."""
    start = time.perf_counter()
    result = function(*args)
    return result, (time.perf_counter() - start) * 1000


def load_data():
    with PARCEL_FILE.open(encoding="utf-8") as f:
        parcel_data = json.load(f)
    with LOCATION_FILE.open(encoding="utf-8") as f:
        location_data = json.load(f)
    return {
        "parcels": parcel_data["parcels"],
        "capacity": parcel_data["vehicle_capacity"],
        "graph": location_data["graph"],
        "depot": location_data["depot"],
    }


def clean_parcels(raw):
    """Coerce parcel fields coming from the browser into the expected types."""
    if not isinstance(raw, list):
        raise ValueError("Parcels must be a list.")
    parcels = []
    for p in raw:
        try:
            parcels.append({
                "id": str(p["id"]).strip(),
                "weight": int(p["weight"]),
                "priority": int(p["priority"]),
                "deadline": int(p["deadline"]),
                "value": int(p["value"]),
                "destination": str(p["destination"]).strip(),
            })
        except (KeyError, TypeError, ValueError):
            raise ValueError(f"Parcel {p.get('id', '?') if isinstance(p, dict) else '?'} has a missing or non-numeric field.")
    return parcels


def get_inputs(body):
    """Use data sent by the browser, falling back to the JSON data files."""
    data = load_data()
    parcels = clean_parcels(body["parcels"]) if "parcels" in body else data["parcels"]
    capacity = int(body.get("capacity", data["capacity"]))
    graph = body.get("graph", data["graph"])
    depot = body.get("depot", data["depot"])
    return parcels, capacity, graph, depot


def plan_route(selected, graph, depot):
    """Dijkstra all-pairs on the required nodes, then Nearest Neighbor TSP."""
    destinations = sorted({p["destination"] for p in selected})
    missing = [d for d in destinations if d not in graph]
    if missing:
        raise ValueError(f"Destination(s) missing from the network: {', '.join(missing)}")
    required = [depot] + [d for d in destinations if d != depot]
    if len(required) == 1:
        return {"route": [depot], "total_distance": 0, "legs": [], "matrix": {}, "nodes": required}

    (distance_matrix, path_matrix), dijkstra_ms = timed(all_pairs_shortest_paths, graph, required)
    (route, total), tsp_ms = timed(nearest_neighbor_tsp, distance_matrix, depot)
    legs = [
        {
            "from": route[i],
            "to": route[i + 1],
            "path": path_matrix[route[i]][route[i + 1]],
            "distance": distance_matrix[route[i]][route[i + 1]],
        }
        for i in range(len(route) - 1)
    ]
    return {
        "route": route,
        "total_distance": total,
        "legs": legs,
        "matrix": distance_matrix,
        "nodes": required,
        "dijkstra_ms": dijkstra_ms,
        "tsp_ms": tsp_ms,
    }


# ---------------------------------------------------------------- API actions

def api_data(_body):
    return load_data()


def api_sort(body):
    parcels, *_ = get_inputs(body)
    algorithm = body.get("algorithm", "insertion")
    sort_by = body.get("sort_by", "priority")
    functions = {"insertion": insertion_sort_parcels, "bubble": bubble_sort_parcels}
    if algorithm not in functions:
        raise ValueError("Algorithm must be 'insertion' or 'bubble'.")
    result, ms = timed(functions[algorithm], parcels, sort_by)
    return {"sorted": result, "elapsed_ms": ms, "algorithm": algorithm, "sort_by": sort_by}


def api_knapsack(body):
    parcels, capacity, *_ = get_inputs(body)
    (selected, weight, value, dp), ms = timed(solve_knapsack, parcels, capacity)
    # Re-trace the decision cells so the UI can highlight them in the DP table.
    trace, remaining = [], capacity
    for i in range(len(parcels), 0, -1):
        taken = dp[i][remaining] != dp[i - 1][remaining]
        trace.append({"row": i, "col": remaining, "taken": taken})
        if taken:
            remaining -= parcels[i - 1]["weight"]
    return {
        "selected": selected,
        "total_weight": weight,
        "total_value": value,
        "capacity": capacity,
        "dp": dp,
        "trace": trace,
        "elapsed_ms": ms,
    }


def api_dijkstra(body):
    _, _, graph, depot = get_inputs(body)
    source = body.get("source", depot)
    validate_graph(graph)
    (distances, previous), ms = timed(dijkstra, graph, source)
    paths = {node: reconstruct_path(previous, source, node) for node in graph}
    return json_safe({
        "source": source,
        "distances": distances,
        "previous": previous,
        "paths": paths,
        "elapsed_ms": ms,
    })


def api_plan(body):
    parcels, capacity, graph, depot = get_inputs(body)
    validate_graph(graph)
    (selected, weight, value, _dp), knap_ms = timed(solve_knapsack, parcels, capacity)
    route = plan_route(selected, graph, depot)
    return json_safe({
        "selected": selected,
        "total_weight": weight,
        "total_value": value,
        "capacity": capacity,
        "knapsack_ms": knap_ms,
        **route,
    })


def api_save(body):
    parcels = clean_parcels(body["parcels"])
    capacity = int(body["capacity"])
    with PARCEL_FILE.open("w", encoding="utf-8") as f:
        json.dump({"vehicle_capacity": capacity, "parcels": parcels}, f, indent=2)
    return {"saved": True, "count": len(parcels)}


def read_results_csv():
    if not RESULTS_CSV.exists():
        return []
    with RESULTS_CSV.open(encoding="utf-8") as f:
        return [
            {"algorithm": r["algorithm"], "input_size": int(r["input_size"]), "time_seconds": float(r["time_seconds"])}
            for r in csv.DictReader(f)
        ]


def api_performance(_body):
    return {"rows": read_results_csv(), "source": "results/performance_results.csv"}


def api_benchmark(_body):
    try:  # draw charts off-screen; the server thread has no GUI window
        import matplotlib
        matplotlib.use("Agg")
    except ImportError:
        pass
    from performance import run_benchmarks
    run_benchmarks()  # writes results/performance_results.csv (and the chart if matplotlib exists)
    return {"rows": read_results_csv(), "source": "results/performance_results.csv"}


ROUTES = {
    ("GET", "/api/data"): api_data,
    ("GET", "/api/performance"): api_performance,
    ("POST", "/api/sort"): api_sort,
    ("POST", "/api/knapsack"): api_knapsack,
    ("POST", "/api/dijkstra"): api_dijkstra,
    ("POST", "/api/plan"): api_plan,
    ("POST", "/api/save"): api_save,
    ("POST", "/api/benchmark"): api_benchmark,
}


# ---------------------------------------------------------------- HTTP server

class Handler(BaseHTTPRequestHandler):
    def log_message(self, fmt, *args):
        sys.stderr.write(f"  {self.command} {self.path}\n")

    def send_json(self, status, payload):
        data = json.dumps(payload).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def handle_api(self, method):
        action = ROUTES.get((method, self.path.split("?")[0]))
        if action is None:
            return self.send_json(404, {"error": "Unknown API endpoint."})
        body = {}
        if method == "POST":
            length = int(self.headers.get("Content-Length") or 0)
            if length:
                try:
                    body = json.loads(self.rfile.read(length))
                except json.JSONDecodeError:
                    return self.send_json(400, {"error": "Request body is not valid JSON."})
        try:
            self.send_json(200, action(body))
        except (ValueError, KeyError, TypeError) as error:
            self.send_json(400, {"error": str(error).strip("'\"")})

    def serve_static(self):
        rel = self.path.split("?")[0].lstrip("/") or "index.html"
        target = (FRONTEND_DIR / rel).resolve()
        if FRONTEND_DIR.resolve() not in target.parents or not target.is_file():
            self.send_response(404)
            self.end_headers()
            return
        data = target.read_bytes()
        self.send_response(200)
        self.send_header("Content-Type", CONTENT_TYPES.get(target.suffix, "application/octet-stream"))
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        if self.path.startswith("/api/"):
            self.handle_api("GET")
        else:
            self.serve_static()

    def do_POST(self):
        self.handle_api("POST")


def main():
    no_browser = "--no-browser" in sys.argv
    server = ThreadingHTTPServer((HOST, PORT), Handler)
    url = f"http://{HOST}:{PORT}"
    print(f"Mini-Courier Planner web UI running at {url}")
    print("Press Ctrl+C to stop.")
    if not no_browser:
        threading.Timer(0.8, lambda: webbrowser.open(url)).start()
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nServer stopped.")
    finally:
        server.server_close()


if __name__ == "__main__":
    main()
