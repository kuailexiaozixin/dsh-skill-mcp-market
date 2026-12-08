import re, urllib.request, urllib.error

UA = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 '
                  '(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
}

def get(url):
    try:
        with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=40) as r:
            return r.status, r.read().decode('utf-8', 'replace')
    except urllib.error.HTTPError as e:
        return e.code, ''

st, html = get('https://skillsmp.com/zh/skills/page/2')
# Find the writing-plans card anchor in BODY (after ld+json)
i = html.find('/creators/obra/superpowers/skills-writing-plans', html.find('application/ld+json'))
print('anchor idx=', i)
seg = html[max(0, i - 1200):i + 2600]
print(seg.replace('\\n', ' ')[:3600])
