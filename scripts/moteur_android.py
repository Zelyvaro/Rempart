# -*- coding: utf-8 -*-
"""Prépare le moteur Node.js embarqué dans l'APK (bot hébergé sur le téléphone).
Usage : python scripts/moteur_android.py <dossier>   (bibliothèques extraites des paquets Termux)
Android ne déballe que les fichiers nommés lib*.so : les noms versionnés (libssl.so.4…) sont raccourcis
dans les fichiers et dans leurs dépendances, et les bibliothèques sont cherchées à côté du programme."""
import glob, os, shutil, struct, sys

SRC = sys.argv[1]
OUT = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'android', 'app', 'src', 'main', 'jniLibs', 'arm64-v8a')
NAMES = {
    'libz.so.1': 'libz_r.so', 'libcrypto.so.4': 'libcrypto4.so', 'libssl.so.4': 'libssl4.so',
    'libicui18n.so.79': 'libicui18n79.so', 'libicuuc.so.79': 'libicuuc79.so', 'libicudata.so.79': 'libicudata79.so',
}
TERMUX = b'/data/data/com.termux/files/usr/lib'
FILES = {
    'nodejs-lts/node': 'libnode.so', 'libc++/libc++_shared.so': 'libc++_shared.so', 'c-ares/libcares.so': 'libcares.so',
    'openssl/libcrypto.so.4': 'libcrypto4.so', 'openssl/libssl.so.4': 'libssl4.so', 'zlib/libz.so.1.*': 'libz_r.so',
    'libsqlite/libsqlite3.so.*': 'libsqlite3.so', 'libicu/libicui18n.so.79.*': 'libicui18n79.so',
    'libicu/libicuuc.so.79.*': 'libicuuc79.so', 'libicu/libicudata.so.79.*': 'libicudata79.so',
}

def dynstr(b):
    """Position et taille de la table des noms dynamiques (ELF 64 bits)."""
    shoff, = struct.unpack_from('<Q', b, 0x28)
    size, n, ndx = struct.unpack_from('<HHH', b, 0x3A)
    sh = [struct.unpack_from('<IIQQQQIIQQ', b, shoff + i * size) for i in range(n)]
    names = sh[ndx][4]
    for s in sh:
        end = b.index(b'\0', names + s[0])
        if bytes(b[names + s[0]:end]) == b'.dynstr':
            return s[4], s[5]
    raise SystemExit('.dynstr introuvable')

shutil.rmtree(OUT, ignore_errors=True)
os.makedirs(OUT)
for pat, name in FILES.items():
    src, = glob.glob(os.path.join(glob.escape(SRC), pat))
    b = bytearray(open(src, 'rb').read())
    off, size = dynstr(b)
    t = bytes(b[off:off + size])
    for old, new in NAMES.items():
        assert len(new) <= len(old)
        t = t.replace(b'\0' + old.encode() + b'\0', b'\0' + new.encode().ljust(len(old), b'\0') + b'\0')
    # Bibliothèques cherchées à côté du programme, et non dans le dossier de Termux
    i = t.find(TERMUX)
    while i >= 0:
        end = t.index(b'\0', i)
        t = t[:i] + b'$ORIGIN'.ljust(end - i, b'\0') + t[end:]
        i = t.find(TERMUX)
    b[off:off + size] = t
    open(os.path.join(OUT, name), 'wb').write(b)
    print(name, len(b))
