# PROVENANCE — vendored memogarden-satellite-client

This directory is a VENDORED COPY of the Phase-3 PWA satellite client
library (`memogarden-satellite-client`), frozen at its integration-time
HEAD. It is NOT an npm dependency (no package.json entry — zero runtime
deps policy kept); the copy is updated only by re-running the pinned
copy command after a reviewed lib change.

- Lib repo: `~/memogarden-satellite-client` (worktree at the time of
  copy: `/home/kureshii/.wt/satellite-client`)
- Lib branch: `feat/satellite-client-phase3`
- Lib HEAD (pinned): `9ea1f00b1578231512f219f1fd6c2ac54ab3cadb`
- Lib state at HEAD: 237/237 tests green; `npm run build` emits this
  `dist/` (ESM + d.ts)
- Copy date: 2026-12-31
- Governing impl spec: `~/.wt/satellite-phase2-docs/notes/offline-first-review/phase3/phase3-client-lib-impl-spec.md` §5.b item 1

Copy command (run from `packages/web`, after `npm run build` in the lib
worktree):

```
cp -r /home/kureshii/.wt/satellite-client/dist/. src/vendor/satellite-client/
```

Integrity manifest (sha256, relative to this directory). The guard test
(`test/satellite-vendor.guard.test.ts`) asserts the pinned HEAD hash
above AND this manifest still matches the on-disk files — any drift
(everyday edit, partial copy, lib rebuild at a different HEAD) fails
the suite instead of shipping silently.

```
9aed39a8c0eb3802f22447ceb7bed1656f6edc9fa91eb6ca11e0fddd6849f66f  ./client/discovery.d.ts
c21b7320f63f9f4063406ad4a759d02cb8d1c4ee4bbb7e7e446840cebcd55742  ./client/discovery.js
5e5bc4577f4c282c363b8c5841e9daf7a58040c8c516578e3636a6440280f2d5  ./client/fetchProfile.d.ts
fe60afc77aeeb6a15ab8632c6ec82f5f75c0b4bc9371b62a5f2ee50ac61f32bf  ./client/fetchProfile.js
7ffcf0ec806ce6f10555f441c5fce991a279d432ea9f0a9f9e4a66b881f89528  ./client/fragment.d.ts
e7f3630eec96ab660e2220ba74924d16a289f7e6ac43db1aeb250a905ed24669  ./client/fragment.js
0a27a6031a6a7c13fae842bf3eb9a1e1f8d618c1de313e76e4993552feb7ae59  ./client/handshake.d.ts
182efd116a3b0a366a2175daabc2779b87dee89584db299e9c8c177d138dded8  ./client/handshake.js
3705d07c204ac8c31f0dc9005987c6b8c5e26aca6ab12655f23e4de60155662f  ./client/taxonomy.d.ts
f242f70e91e45434847b58c99ad353ce9cc6ff6c63efa096a9c41a4f90b1cc6f  ./client/taxonomy.js
39434e6e9efebe9a802ecd3a0ff535f373ad6a64a3062d45647663adb8d9297c  ./facade.d.ts
b160edd3a7024eab6b8438b6b9d79631046395c23f094ac5cf799d44c2a09436  ./facade.js
018af5646e71a95c703071126c06d47c6eda2a2a59684a5ec353b3aaaac8b580  ./index.d.ts
97713bc1647f3246370f130a31b9c4bdeacc710e9438f540358477c1713c5ae8  ./index.js
387881cc506345a47e7c4862b0542c7a250eb51bd80fe72e96cbf1dd9bf7082a  ./protocol/canonical.d.ts
a6c242c76c8a7805f80b080244b1a8bcaecaa28350019391db55eeaf8bce822f  ./protocol/canonical.js
714385d279fbf447e87fc193c0446d9000f52fdd34ae219466601c76c2bf9e14  ./protocol/grammars.d.ts
397d1d55bd80150bdafc6fec719610dfe84a1a42270f8d151a1a51241ad9d0f1  ./protocol/grammars.js
c3f8c929cd5bdf87ef761b4254bed4c666ea70485727027ff7ab5986c403840e  ./protocol/hash.d.ts
20ec16be106d8d836266c62f353a511e569caa9e631bb2e3aff5a6be6c06ddce  ./protocol/hash.js
b1882776d145f841f3be33c4369905ad68a16d2568a4d69f9570e8568cccf27a  ./protocol/types.d.ts
da3b6db73a9e3177e288963265d2fbaeeb2e24cd1a71b34abeadfe3fdfc7e2d3  ./protocol/types.js
3b6deb7cca31019134083f55cb9ec837b81767be40e11f1fae96dadc658143fc  ./protocol/vectors.d.ts
1f746804ffca70f6d27549e97fbcb7957b5ddbf44d85c7a1e493fb88affb89c7  ./protocol/vectors.js
22ce56a52d7d5073a90e9dde52ba3a34bf4474bd17bf49b44ad1dd0497e0d6b0  ./protocol/verify.d.ts
0a5e1b210882c75d9a44c12ecf4d4bff245abe437e08e68bc81a838b682f14e2  ./protocol/verify.js
e089d0788db139621152deac66621400fedf13527f43a6771bb1b5a7bf4e549b  ./store/capability.d.ts
22577412e57600ccd2bdf3e6c048fb107a485113c583077e8b282ed59c4ec046  ./store/capability.js
1dd9983d862fcb6d6220f4628fe2d66e38319ea68b80662d27919964f25b887f  ./store/lna.d.ts
37b05100a66cd4613d9fc82081d464f22ecabbb48caed6c5176f2bfd94e7a531  ./store/lna.js
6a182fd4e8d59b4065f060e4c11c7f342dafb87904fcf5ca8838ec379089194b  ./store/outbox.d.ts
571e4b54bd2a5d3ca33a4196824e587c3a74fa582f0a29652a458c467a1c9bff  ./store/outbox.js
a3075af3d74866d1b62cb15a61beef4a44fc3f35e5505dada9f39b05d578cab2  ./store/storage.d.ts
62153f01685df324a5d7c7c1eed53c1548aab1e824dd8971717975b5ba042530  ./store/storage.js
```

Note for CSP-bearing PWAs (readly has none — repo-wide grep, 2026-12-31):
the lib dials `https://127.0.0.1:<port>` at runtime, so a
`connect-src` policy must allow loopback https explicitly. See the lib
README at the pinned HEAD for the normative wording.
