import urllib.request, json, time

UA = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
                '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'accept': 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
}
BASE = 'https://skillsmp.com/api/v1/skills/search'

def get(q, extra=None):
    u = BASE + '?q=' + q + '&page=1&limit=50'
    if extra:
        for k, v in extra.items():
            u += '&' + k + '=' + v
    req = urllib.request.Request(u, headers=UA)
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            return json.loads(r.read())
    except Exception as e:
        return {'err': str(e)}

# Try category param on v1
for cat in ['development', 'dev', 'code', 'tool', 'ai']:
    r = get(cat)
    d = r.get('data') or {}
    p = d.get('pagination') or {}
    n = len(d.get('skills') or [])
    print('cat=%s: n=%d total=%s hasNext=%s err=%s' % (cat, n, p.get('total'), p.get('hasNext'), r.get('err')))
    time.sleep(0.5)