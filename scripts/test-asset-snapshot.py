#!/usr/bin/env python3
"""Read-only parity check against the asset producer's actual snapshot directory."""
import argparse
import base64
import io
import json
import zipfile
import hashlib
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'backend'))
from app.crossink_assets import parse_catalog, parse_json, MAX_COMPANION_BYTES
from app.asset_validation import validate_hyphenation

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('snapshot', type=Path)
p.add_argument('--incompatible-snapshot', type=Path,
               help='Older snapshot whose editor source/keyset must be rejected')
p.add_argument('--bundle-output', type=Path, help='Write verified hyphenation collections for frontend ZIP regression')
p.add_argument('--source-review-bundle', type=Path,
               help='Add the real reviewed source ZIP to fixture indexes in memory only; not publication or approval')
a = p.parse_args()
meta = parse_json((a.snapshot / 'snapshot.json').read_bytes(), MAX_COMPANION_BYTES)
assert meta['revision'] == a.snapshot.name
target = parse_json((a.snapshot / 'editor/language-template.json').read_bytes(), MAX_COMPANION_BYTES)
source, keyset = target['englishSourceSha256'], target['keysetSha256']
old_target = (parse_json((a.incompatible_snapshot / 'editor/language-template.json').read_bytes(), MAX_COMPANION_BYTES)
              if a.incompatible_snapshot else None)
source_zip = None
if a.source_review_bundle:
    bundle_bytes = (a.source_review_bundle / 'bundle.json').read_bytes()
    assert hashlib.sha256(bundle_bytes).hexdigest() == a.source_review_bundle.name
    bundle = json.loads(bundle_bytes)
    content = {'bundle.json': bundle_bytes}
    for ref in bundle['files']:
        local = (a.source_review_bundle / ref['path']).resolve()
        assert local.is_relative_to(a.source_review_bundle.resolve())
        data = local.read_bytes()
        assert len(data) == ref['bytes'] and hashlib.sha256(data).hexdigest() == ref['sha256']
        content[ref['path']] = data
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, 'w', compression=zipfile.ZIP_STORED) as archive:
        for name, data in sorted(content.items()):
            info = zipfile.ZipInfo(name, date_time=(1980,1,1,0,0,0))
            info.create_system = 3; info.external_attr = 0o100644 << 16
            archive.writestr(info, data)
    source_zip = buffer.getvalue()
    assert len(content) == 47 and len(source_zip) == 1767291
    assert hashlib.sha256(source_zip).hexdigest() == 'a331b63ed580279fbdc510765c00c98919812456a0839971a69bac98d633a0b9'
    print('Fixture-only source association: exact 47-file source ZIP verified; no approval record changed.')
for channel in ('stable', 'rc'):
    for kind in ('hyphenation', 'translation'):
        body = (a.snapshot / 'catalogs' / channel / (kind+'.json')).read_bytes()
        cat = parse_catalog(body, kind, channel, source, keyset)
        assert cat['revision'] == a.snapshot.name
        for entry in cat['entries']:
            suffix = '.cphyph' if kind == 'hyphenation' else '.yaml'
            data = (a.snapshot / kind / (entry['sha256']+suffix)).read_bytes()
            assert len(data) == entry['bytes'] and hashlib.sha256(data).hexdigest() == entry['sha256']
            if kind == 'hyphenation': validate_hyphenation(data, entry['code'])
        print(f'{channel}/{kind}: {len(cat["entries"])} payloads, {len(body)} catalog bytes; digest {hashlib.sha256(body).hexdigest()}')
print('Actual producer snapshot parity passed. This does not approve licenses, publication, or hardware behavior.')

# Exercise the real consumer's full retrieval pipeline against immutable producer
# files. Discovery is fixture-wired here only; nothing is published or approved.
import asyncio
from unittest.mock import patch
from app import crossink_assets as assets
async def check_consumer():
    for kind in ('hyphenation', 'translation'):
        body = (a.snapshot / 'catalogs/stable' / (kind+'.json')).read_bytes()
        cat = parse_json(body, 8192)
        digest = hashlib.sha256(body).hexdigest()
        async def fetch(path, limit):
            if path == f'catalogs/stable/{kind}.json':
                data = body
            else:
                prefix = f'snapshots/{a.snapshot.name}/'
                assert path.startswith(prefix)
                local = (a.snapshot / path[len(prefix):]).resolve()
                assert local.is_relative_to(a.snapshot.resolve())
                zip_path = prefix + 'source/review-bundle-' + a.source_review_bundle.name + '.zip' if source_zip else ''
                if source_zip and path == zip_path:
                    data = source_zip
                else:
                    data = local.read_bytes()
                    if source_zip and kind == 'hyphenation' and path in (prefix+'sources.json', prefix+'notices.json'):
                        index = json.loads(data)
                        for item in index['hyphenation'].values():
                            item['files'].append(dict(path=zip_path, bytes=len(source_zip), sha256=hashlib.sha256(source_zip).hexdigest()))
                        data = json.dumps(index, separators=(',', ':')).encode()
            assert len(data) <= limit, (path, len(data), limit)
            return data
        with patch.object(assets, 'fetch_repository', fetch):
            for entry in cat['entries']:
                result = await assets.download_asset(kind, 'stable', cat['revision'], digest, entry['code'],
                                                     source, keyset)
                if kind == 'hyphenation':
                    collection = parse_json(result.data, assets.MAX_BUNDLE_WIRE_BYTES)
                    delivered = {f['path']:base64.b64decode(f['data']) for f in collection['files']}
                    pack = delivered[f"hyph-{entry['code']}.cphyph"]
                    assert len(pack) == entry['bytes'] and hashlib.sha256(pack).hexdigest() == entry['sha256']
                    for index_name in ('sources.json', 'notices.json'):
                        prefix = f'snapshots/{a.snapshot.name}/'
                        index = parse_json(delivered[prefix+index_name], MAX_COMPANION_BYTES)
                        for ref in index[kind][entry['code']]['files']:
                            content = delivered[ref['path']]
                            assert len(content) == ref['bytes'] and hashlib.sha256(content).hexdigest() == ref['sha256']
                    if a.bundle_output:
                        a.bundle_output.mkdir(parents=True, exist_ok=True)
                        (a.bundle_output / f"{entry['code']}.json").write_bytes(result.data)
                else:
                    assert len(result.data) == entry['bytes']
            if kind == 'translation' and old_target:
                old_source, old_keyset = old_target['englishSourceSha256'], old_target['keysetSha256']
                assert old_source != source and old_keyset != keyset, 'Expected a changed source and keyset fixture'
                for rejected_source, rejected_keyset in ((old_source, keyset), (source, old_keyset),
                                                        (old_source, old_keyset)):
                    try:
                        await assets.download_asset(kind, 'stable', cat['revision'], digest, cat['entries'][0]['code'],
                                                    rejected_source, rejected_keyset)
                    except assets.AssetCatalogError as error:
                        assert 'source/string contract' in str(error), str(error)
                    else:
                        raise AssertionError('Mismatched target contract was accepted')
                print('Actual backend rejects old-source, old-keyset, and fully old target contracts.')
        print(f'Actual consumer retrieval + companion verification: {len(cat["entries"])} {kind} assets passed (local fixture transport).')
asyncio.run(check_consumer())
