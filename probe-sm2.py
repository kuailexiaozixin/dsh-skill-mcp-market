import urllib.request, urllib.error, re

UA = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
                  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'accept': 'text/xml,application/xml,*/*',
}

def get(url):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
            return r.status, r.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        try:
            return e.code, e.read().decode('utf-8', 'replace')[:120]
        except Exception:
            return e.code, ''
    except Exception as e:
        return -1, str(e)

st, idx = get('https://skillsmp.com/sitemap.xml')
print('index status', st)
urls = re.findall(r'<loc>([^<]+)</loc>', idx)
print('sub sitemaps:', urls)
for u in urls:
    st, body = get(u)
    n = body.count('<loc>')
    print(f'  {u.split("/")[-1]:28s} status={st} len={len(body)} locs={n}')
    m = re.findall(r'<loc>([^<]+)</loc>', body)[:2]
    if m:
        print('     sample:', m)