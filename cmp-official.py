import urllib.request, urllib.error, json, re

UA = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'accept': 'application/json, text/plain, */*',
  'accept-language': 'en-US,en;q=0.9',
}

def get(url, headers=None, method='GET', data=None):
    h = dict(UA)
    if headers: h.update(headers)
    body = json.dumps(data).encode() if data is not None else None
    if data is not None: h['content-type'] = 'application/json'
    req = urllib.request.Request(url, headers=h, method=method, data=body)
    try:
        with urllib.request.urlopen(req, timeout=40) as r:
            return r.status, r.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        return e.code, ''
    except Exception as e:
        return -1, str(e)[:60]

print('=== 官网宣称数（各站权威口径）===')

# skillsmp: homepage JSON-LD numberOfItems
st, body = get('https://skillsmp.com/zh')
m = re.search(r'"numberOfItems":(\d+)', body)
print('skillsmp homepage numberOfItems =', m.group(1) if m else f'status={st} (blocked)')

# skillsmp: sitemap browsable index
st, sm = get('https://skillsmp.com/sitemaps/skills-popular.xml')
n1 = sm.count('<loc>')
st2, sm2 = get('https://skillsmp.com/sitemaps/skills-discovered.xml')
n2 = sm2.count('<loc>')
print('skillsmp sitemap browsable =', n1, '+', n2, '=', n1 + n2)

# trusttools
st, body = get('https://ai.trusttools.cn/api/skills?page=1&limit=1')
try:
    j = json.loads(body)
    print('trusttools api total =', (j.get('pagination') or {}).get('total'), 'status=', st)
except Exception as e:
    print('trusttools api ERR', st, str(e)[:40])

# clawhub
st, body = get('https://clawhub.ai/api/v1/skills?limit=1')
try:
    j = json.loads(body)
    print('clawhub api total =', j.get('total'), 'status=', st)
except Exception as e:
    print('clawhub api ERR', st, str(e)[:40])

# skillhub
st, body = get('https://api.skillhub.cn/api/v1/skills?pageSize=1&page=1')
try:
    j = json.loads(body)
    d = j.get('data') or j
    print('skillhub api total =', d.get('total') or d.get('totalCount') or d.get('TotalCount'), 'status=', st)
except Exception as e:
    print('skillhub api ERR', st, str(e)[:40])

# modelscope
st, body = get('https://www.modelscope.cn/api/v1/dolphin/skills', method='PUT',
                data={'PageSize': 1, 'PageNumber': 1, 'Query': ''})
try:
    j = json.loads(body)
    d = j.get('Data') or {}
    print('modelscope api total =', d.get('TotalCount'), 'status=', st)
except Exception as e:
    print('modelscope api ERR', st, str(e)[:40])

# lobehub (payment wall on pages; API endpoint may still answer)
st, body = get('https://market.lobehub.com/api/v1/plugins/categories')
try:
    j = json.loads(body)
    rows = j if isinstance(j, list) else (j.get('categories') or [])
    tot = sum(int(r.get('count') or 0) for r in rows)
    print('lobehub mcp categories sum =', tot, 'n=', len(rows), 'status=', st)
except Exception as e:
    print('lobehub mcp categories ERR', st, str(e)[:40])

# skills.sh sitemap browsable
st, idx = get('https://www.skills.sh/sitemap.xml')
locs = re.findall(r'<loc>([^<]+)</loc>', idx)
total_skills = 0
for u in locs:
    if 'skills-' in u:
        s2, b2 = get(u)
        total_skills += b2.count('<loc>')
print('skills.sh sitemap skills =', total_skills, 'status=', st)
