"""Prepara uma versão para publicar: python construir.py NUMERO "o que mudou"
Escreve versao.json (com as somas SHA-256) e instalar-hub.sh."""
import base64, hashlib, io, json, os, re, sys, tarfile, textwrap
os.chdir(os.path.dirname(os.path.abspath(__file__)))
FILES = ['server.js', 'index.html', 'sw.js', 'manifest.json', 'icon.svg', 'arrancar.sh']
versao, notas = int(sys.argv[1]), sys.argv[2]

page = open('index.html', encoding='utf-8').read()
page, n = re.subn(r'var V = \d+;', 'var V = %d;' % versao, page)
assert n == 1
open('index.html', 'w', encoding='utf-8', newline='\n').write(page)

data = {}
for f in FILES:
    data[f] = open(f, 'rb').read().replace(b'\r\n', b'\n')
    open(f, 'wb').write(data[f])
data['versao.json'] = json.dumps({'versao': versao, 'notas': notas, 'ficheiros': {f: hashlib.sha256(data[f]).hexdigest() for f in FILES}}, ensure_ascii=False, indent=1).encode()
open('versao.json', 'wb').write(data['versao.json'])

b = io.BytesIO()
with tarfile.open(fileobj=b, mode='w:gz') as t:
    for f, d in data.items():
        i = tarfile.TarInfo(f); i.size = len(d); i.mode = 0o755 if f.endswith('.sh') else 0o644
        t.addfile(i, io.BytesIO(d))
sh = open('instalar.modelo.sh', encoding='utf-8').read().replace('\r\n', '\n')
sh = sh.replace('@@DADOS@@', '\n'.join(textwrap.wrap(base64.b64encode(b.getvalue()).decode(), 76)))
open('instalar-hub.sh', 'w', encoding='utf-8', newline='\n').write(sh)
print('versão', versao, 'pronta')
