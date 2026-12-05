// 0.5.255 订正：basis-promise 测试措辞 + total-lie 420s 超时（CI 两红）。
//  - src/sources.js：两处「冒充全库」措辞改为「不把局部计数说成总数全库」（T1 锁）；
//    头注释「目录清单只登记约 2 万条，远未覆盖全库约 162 万」改为「…远未覆盖首页自报的
//    约 162 万总量」（T1b 新锁：「约 2 万」不得与「全库」并提）。
//  - src/home.js safeTempDir：CI（ubuntu）TEMP/TMP 未设置且 os.tmpdir() 不可用时，旧兜底
//    ~/.dsh/tmp 在 HOME 被沙箱隔离到不可写位置时 mkdtempSync 反复 ENOENT，是 total-lie
//    420s 单套件超时的根因。新兜底序：① cwd 下 .dsh-tmp；② ~/.dsh/tmp；③ os.tmpdir()。
//  - test/test-skillsh-total-lie.mjs S1/S1b/S2/S4：冷缓存真取回改热缓存契约（先灌缓存
//    再读），锁 hint/total 口径不变量，不锁冷路径取回速度（速度由 test-nocache 段覆盖）。
//  - test/test-skillsh-basis-promise.mjs：新增 T1b 锁「约 2 万」与「全库」不得并提。
//  - src/sources.js：skillsShFullCatalogLocal 加 export（S4 热路径判据需要直接引用）。
