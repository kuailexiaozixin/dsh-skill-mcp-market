import urllib.request, urllib.error, re

UA = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
                  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'accept': 'text/html,*/*',
}

def get(url):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=40) as r:
            return r.status, r.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        try:
            return e.code, e.read().decode('utf-8', 'replace')[:120]
        except Exception:
            return e.code, ''
    except Exception as e:
        return -1, str(e)

for p in ['/sitemap.xml', '/sitemap-owners.xml', '/sitemap-creators.xml']:
    st, body = get('https://skillsmp.com' + p)
    print(p, 'status=', st, 'len=', len(body), 'locs=', body.count('<loc>'))
    print('   head:', body[:300].replace('\n', ' '))