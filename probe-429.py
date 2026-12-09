import urllib.request, urllib.error, json

UA = {
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
                '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'accept': 'application/json, text/plain, */*',
}
try:
    with urllib.request.urlopen(urllib.request.Request(
        'https://skillsmp.com/api/v1/skills/search?q=zz&page=1&limit=50', headers=UA
    ), timeout=30) as r:
        d = json.loads(r.read())
        print('OK n=', len((d.get('data') or {}).get('skills') or []))
except urllib.error.HTTPError as e:
    print('HTTP', e.code, e.headers.get('retry-after'), e.headers.get('rate-limit-reset'))
except Exception as e:
    print('err', str(e))