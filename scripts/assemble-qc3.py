import io
src = io.open('scripts/gen-spaceship-qc2.mjs', encoding='utf-8').read()
head = src[:src.index('// ---- step 1')]
tail = src[src.index('const outDir'):]
body = io.open('scripts/qc3-body.txt', encoding='utf-8').read()
io.open('scripts/gen-spaceship-qc3.mjs', 'w', encoding='utf-8').write(head + body + tail)
print('assembled')