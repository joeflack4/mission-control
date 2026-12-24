"""Runs skill-costs' own code for collector-parity.test.ts. Nothing here counts anything itself.

usage: skill_costs.py SKILL_COSTS_DIR send ADDRESS PROJECTS   (the token is read from standard input)
       skill_costs.py SKILL_COSTS_DIR dry PROJECTS
       skill_costs.py SKILL_COSTS_DIR report DATABASE_URL TIME_ZONE  (the collectors' bodies on standard input)

The report needs skill-costs' server code but not its Python packages: the database is reached with psql.
"""
import contextlib, json, os, subprocess, sys
from datetime import datetime

repo, command = sys.argv[1], sys.argv[2]
sys.path[:0] = [os.path.join(repo, "collector"), repo]
TIMES = {"first_ts", "last_ts", "started_at", "created_at", "last_seen"}


def quote(value):
    if value is None:
        return "null"
    if isinstance(value, (bool, int, float)):
        return str(value)
    return "'" + str(value).replace("'", "''") + "'"


class Database:
    """As much of a psycopg connection as app/ingest.py and app/report.py use."""

    def __init__(self, url):
        self.url, self.rows = url, []

    def run(self, sql):
        done = subprocess.run([os.environ.get("PSQL", "psql"), "-X", "-q", "-A", "-t", "-v", "ON_ERROR_STOP=1", "-d", self.url],
                              input=sql, capture_output=True, text=True)
        if done.returncode:
            raise RuntimeError(done.stderr)
        return done.stdout

    def execute(self, sql, values=None):
        if isinstance(values, dict):
            sql = sql % {name: quote(value) for name, value in values.items()}
        elif values is not None:
            sql = sql % tuple(quote(value) for value in values)
        self.rows = []
        if sql.lstrip().lower().startswith("select"):
            found = json.loads(self.run(f"select coalesce(json_agg(q), '[]') from ({sql}) q"))
            self.rows = [{k: datetime.fromisoformat(v) if k in TIMES and v else v for k, v in row.items()} for row in found]
        elif not sql.startswith("lock table"):
            self.run(sql)
        return self

    def executemany(self, sql, many):
        for values in many:
            self.execute(sql, values)

    def fetchall(self):
        return self.rows

    def __iter__(self):
        return iter(self.rows)

    @contextlib.contextmanager
    def cursor(self):
        yield self

    @contextlib.contextmanager
    def transaction(self):
        yield


if command == "send":
    import skill_costs as collector
    token = sys.stdin.readline().strip()
    collector.read_token = lambda: token  # never the Keychain
    collector.run({"url": sys.argv[3], "projects": sys.argv[4]})
elif command == "dry":
    import skill_costs as collector
    collector.run({"projects": sys.argv[3]}, dry_run=True)
elif command == "report":
    from app import ingest, report
    db = Database(sys.argv[3])
    with open(os.path.join(repo, "app", "schema.sql"), encoding="utf-8") as schema:
        db.run(schema.read())
    computers = json.load(sys.stdin)
    for number, computer in enumerate(computers):
        db.execute("insert into computers (id, name, token_hash) values (%s, %s, 'none')", (f"c{number}", computer["name"]))
        sent = computer["sent"]
        for session in sent["sessions"]:
            requests = [r for r in sent["requests"] if r["session_id"] == session["session_id"]]
            ingest.store(db, f"c{number}", *ingest.parse({"sessions": [session], "requests": requests}))
    out = []
    for days in (0, 1, 7, 30):
        for whole in (True, False):
            built = report.build(db, days=days, tz=sys.argv[4], whole_runs=whole)
            out.append({
                "days": days, "runs": "whole" if whole else "label",
                "skills": {s["skill"] or "": s["cost"] for s in built["skills"]},
                "computers": {s["skill"] or "": {c["name"]: c["cost"] for c in s["computers"]} for s in built["skills"]},
                "unpriced": built["unpriced"],
            })
    print(json.dumps(out))
