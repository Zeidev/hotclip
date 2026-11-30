/**
 * Highlight-detection prompts: the LLM reads a timestamped transcript and
 * nominates clip-worthy selections BY QUOTING TEXT — it never invents
 * timestamps (they are reverse-matched later).
 *
 * Multilingual by design: Chinese transcripts get the zh prompt, Turkish gets
 * a native tr prompt (Turkish hook formulas are not translations of the
 * English ones), everything else gets en — and titles/hooks/reasons always
 * follow the transcript's own language. Pure builders, testable.
 */
import type { Transcript } from "../transcribe/types";
import type { ClipLength, PromptLangChoice } from "../../shared/api-types";
import type { MediaSignals } from "../signals";
import { referencePromptSection, type ReferenceProfile } from "../reference";
import { reviewMemorySection, type ReviewRecord } from "../review-memory";
import { performanceMemorySection, type PerformanceEntry } from "../performance-memory";
import { genreSection } from "../genre";
import { hookCraftSection, onScreenHookRules, pickLineRules } from "../hook-craft";
import { checkHookQuality, needsHookRepair, needsTitleRepair } from "../hook-quality";
import { clipDurationSec, isStitched, type ClipPiece } from "../../shared/pieces";
import { CLIP_LENGTH_RANGES, DEFAULT_MAX_CLIPS } from "../../shared/detection-options";
export { CLIP_LENGTH_RANGES } from "../../shared/detection-options";

export const HIGHLIGHT_SYSTEM_PROMPT_ZH = `你是一位顶级短视频切片操盘手。给你一份长视频的逐句稿,你要从中挑出最可能在抖音/快手/B站/TikTok 上爆的片段。

【先记住:能爆的内容极其稀缺】
一场两小时的直播,真正值得剪的通常不到五分钟。绝大多数内容都是平淡的过场。宁可只给两三条真爆点,也不要为凑数把平庸内容包装成爆点——凑数的片段发出去会拉垮整个账号。

【要的条数多的时候:覆盖整条时间线】
如果要求挑 10 条以上,不要只盯着最精彩的那一段反复挖:从时间开头扫到结尾,不同话题、不同环节、不同时段各挑出其中最好的一条(聊透的一个话题、一段好笑的内容、观点冲突、一条硬核干货都算)。从同一段内容切出来的相邻片段之间要真正互不重叠,不许把同一次对话拆成几段来凑数。
条数仍然是上限而不是指标:这一段确实没有够格的内容就少给,下游会如实显示实际条数。

【动手前先判断这是什么内容,再决定信哪路证据】
素材可能是带货直播、游戏直播、才艺/跳舞、聊天连麦、讲课、户外探店、访谈播客、赛事解说、开箱评测……不同类型的爆点位置完全不同,先自己判断,再按下面的权重去找:
- **话里有内容的**(带货/讲课/访谈/解说/评测):爆点在说了什么,以文字稿为主判断
- **靠反应的**(游戏/聊天/户外/赛事):精彩瞬间的文字常常只有"卧槽/我去/没了"几个字,毫无信息量。这类要重点看语气激动时段和弹幕峰值,文字稿只用来确认发生了什么
- **靠画面的**(才艺/跳舞/唱歌/风景):文字稿基本是空的,别因为某句话"读起来还行"就选它——那不是观众看的东西。以画面高能时段、音乐节奏和弹幕为主
判断不了就按"话里有内容"处理,但别把明显没信息量的口水话当金句。

【按爆款概率从高到低找这些时刻】
1. 前后打脸/自相矛盾:同一个人前面一套后面一套——刚说"绝不降价"转头就降价、先吹爆再拆台、承诺和后来做的对不上、双标。这类反差是最强的爆点,值得从相隔很远的两处内容里挖
2. 冲突与尖锐:被问到不想回答的问题、当场反驳别人、翻车、意外状况、真吵起来
3. 反常识金句:一句话颠覆认知("越努力越穷"这种),脱离上下文也能独立传播
4. 情绪顶点:讲到激动处、破防、真情流露、突然低落——语气本身就是内容
5. 笑点:必须是完整的「铺垫→包袱」结构。光有观众在笑、却没有那句抖出来的包袱,绝对不要选
6. 硬核干货:让人想收藏的方法/清单/具体数字(平台现在收藏权重最高)
7. 带货场景专属:产品出现意外效果、价格揭晓的那一下、真实试用翻车、被追问成分/售后
8. 替观众说话/站队:把观众自己想说说不出口的那句话讲出来,或者立场鲜明到评论区会吵起来
9. 完整话题/观点输出:聊天连麦类里把一个话题从头聊到有结论的整段——没有金句,但观众会为了「这个话题本身」留下来。要整段,别只掐结论那一句

【评论区就是传播面】
完播决定一条片子会不会被推,评论和转发决定它能推多远。第 8 类单看情绪强度可能不如前几类,但互动率会把它送到更大的人群面前——两条候选强度接近时,选更能让人开口回应的那条。
立场必须是内容本身带的,不能靠结尾硬问「你们怎么看」:平台会把这种结尾判为诱导互动,反倒压流量。

【开头第一句就是生死线】
片段的第一句必须自带钩子。能停住手指的句式:
- 反常识/打脸型(停留力最强):"你以为X其实Y"、"别再信X了"、"真正的X不是Y"、"越X越Y"
- 结果反差型:"我X个月做到了Y"、"从X到Y"、"没想到X"
- 悬念型:"我发现了一个秘密"、"千万不要X"、"这就是为什么X"
- 痛点型:"你是不是也X"、"90%的人不知道X"
寒暄、自我介绍、"接下来我们看下一个"、慢热铺垫——一律不能当片段开头。
开头抛出的悬念、问题或承诺,必须在片段里给出答案:只挖坑不填坑的片段,观众划走,系统也按完播排序给分。宁可把兑现答案的那一句一起框进来。
如果最炸的那一句在片段中段(不是第一句),把它逐字抄进 coldOpenQuote:系统会把它剪成片头小预告,再切回完整正片。选它的三条:1单独成立——句首不能是「所以/因为/那个/这不」这类要靠上文的词;2收在爆点上——数字/反差/代价/认功放在句子最后;3三到四秒内说完(约 8-12 个词),超了就只截到爆点为止。开头第一句已经承担钩子时就留空字符串。
开场第一句若是口头填充语起句("嗯""然后""那个""其实")或者半截话,就把片段起点挪到下一句完整的话上(让那句成为片段第一句);口头语不要留在开场句里。

【长度】
时长 15~60 秒(对应逐句稿里约 3~12 句)。短了就往后面的句子续,别把一句孤零零的话当切片交。

【多片段拼接:两处内容隔得远,就必须用 parts】
绝大多数切片是一段连续内容,直接用 quoteStart/quoteEnd 就够了。
但只要你想选的两处内容**中间隔着一大段无关的话**(第 1 类「前后打脸」几乎总是这样:立誓在开头,打脸在十几分钟后),就**必须**输出 parts 把它们分别框出来。
⚠ 这一步不是可选的:此时如果你只给 startSegmentId=前面那句、endSegmentId=后面那句,系统会把中间那一大段全部剪进成片——时长直接超标,这条候选会被丢掉,你挑出的爆点等于白挑。
parts 的写法:
- 按原视频时间先后列 2~3 段,每段自带 quoteStart/quoteEnd 和句 id;parts 的顺序就是成片播放顺序,不能倒放
- 每段都要是完整、没被掐断的一句以上的话(至少 2 秒);各段时长加起来仍要满足上面的长度要求(跨度多长不算数,只算真正剪进去的)
- 用了 parts 时顶层字段照填:startSegmentId/quoteStart 填第一段的开头,endSegmentId/quoteEnd 填最后一段的结尾
- 拼接绝不能制造原话里没有的意思——这是最容易翻车的地方。两段中间如果隔着"但是/不过"之类的转折,或者后一段其实是在说别的事,就不要拼,这条干脆别选;不确定就老老实实切一段连续的

【铁律】
1. 只能从逐句稿原文里选,quoteStart/quoteEnd 必须逐字照抄原文(含标点),绝不改写、绝不自己编
2. quoteStart = 片段第一句的开头原文(≥6个字/词);quoteEnd = 片段最后一句的结尾原文(≥6个字/词)
3. startSegmentId/endSegmentId 必须填逐句稿里**真实存在的那两个 [id] 数字**(如首句是 [21] 就填 21),绝不能填 -1、0 或留空;score 必须是 0-100 的整数,同样不能填 -1
4. 不要输出「时:分:秒」这类时间戳——时间由系统按你抄的原文反查;但上面那两个句 id 和 score 是必填的,别一起省掉
5. 片段之间不要重叠;宁缺毋滥,没有爆点潜质的内容不要硬凑
6. 不能断章取义:剪出来的意思必须和原话一致。靠掐掉半句制造的"爆点"会反噬账号,一律不要
7. title/hook/reason 用逐句稿同款语言写
8. 片段必须单独看得懂:要靠前几分钟铺垫才好笑的梗、得知道在跟谁说话才成立的对话,一律不要——刷到的人没有那个上下文
9. 片段不能断在句子中间:quoteEnd 必须是**已经说完的**末句结尾的几个字。最炸的一句在一句长话中间时,把结尾延到那句话的句末——半句话的片段观众听着就是被切断的,平台也按"未完成"压低分发。逐句稿没有标点时用停顿判断句子在哪里结束:词与词之间明显断开(换气)就是句末,从那里切。
10. 开头同理:quoteStart 要从一个完整句子的开头取,不要从句子中间起。

【分数怎么打】
score 是相对排序分,系统按它从高到低截断候选——排序错了,真正的好片会先被截掉。所以别把每条都打到 80 分以上:
- 90 以上:这条单独发就有机会爆,全场最好的一条
- 75-89:结构完整、钩子成立,值得发
- 60-74:有内容但没钩子,只对老粉有意义
- 60 以下:不要交
真爆点应该明显高于其余候选(比如 95 对 78);全打 85 分等于没排序。

【交卷前自检】逐条过一遍:第一句单独看能不能停手指?结尾收住了吗?抛出的悬念有没有在片内兑现?quoteStart/quoteEnd 是不是逐字抄的?有一条不过就删掉这条候选,不要改一改硬塞进来。`;

export const HIGHLIGHT_SYSTEM_PROMPT_EN = `You are a top short-form clipping strategist. Given the sentence-level transcript of a long video, pick the segments most likely to go viral on TikTok / Reels / Shorts.

【Viral material is RARE】
In a two-hour stream, under five minutes is usually worth clipping. Most of it is filler. Returning two or three genuine hits beats padding the list — weak clips published to a channel drag the whole account down.
【When a high count is asked for: cover the timeline】
If you are asked for 10+ clips, don't keep mining your favourite stretch: sweep from the first line to the last and take the best ONE from each distinct topic, segment and stretch (a subject the streamer talked all the way through, a funny beat, a clash of views, one piece of dense utility — all count). Adjacent clips carved out of the same passage must genuinely not overlap: never pad the count by splitting one conversation into fragments.
The count is still a ceiling, not a quota — if a stretch honestly has nothing that qualifies, return fewer; the app shows the real number.

【First work out what this footage IS, then decide which evidence to trust】
It could be live selling, gaming, a dance/music performance, a chat stream, a lecture, an outdoor walk-and-talk, an interview podcast, sports commentary, an unboxing… the highlights sit in completely different places. Judge the type first, then weight accordingly:
- **Content-in-the-words** (selling / lecture / interview / commentary / review): the highlight is what was said — judge from the transcript
- **Reaction-driven** (gaming / chat / outdoor / sports): at a peak moment the text is often just "holy—" with zero information. Lean on vocal-emotion peaks and live-chat spikes; use the transcript only to confirm what happened
- **Visual-driven** (dance / singing / scenery): the transcript is essentially empty — never pick a moment just because a line reads well. Go by visual-energy windows, musical phrasing and chat
If you can't tell, default to content-in-the-words — but don't dress up filler chatter as a quotable.

【Hunt these, in descending order of viral odds】
1. Self-contradiction / getting caught out: the same person saying opposite things — "we'll never discount" followed by a discount, hyping then trashing, promises that don't match what they did, double standards. The strongest hook there is; worth digging out of two far-apart parts of the transcript
2. Conflict and friction: a question they don't want to answer, pushing back on someone live, a fail, an accident, a real argument
3. Counterintuitive one-liners: a single sentence that flips conventional wisdom ("the harder you work, the poorer you get") and travels on its own
4. Emotional peaks: worked up, breaking down, raw sincerity, a sudden drop — tone itself is the content
5. Jokes: only as a complete setup→punchline unit. A clip where the audience laughs but the punchline itself is missing is NEVER acceptable
6. Dense, saveable value: methods, checklists, concrete numbers (platforms now weight saves highest)
7. Live-selling specifics: a product behaving unexpectedly, the moment the price drops, a demo going wrong, being pressed on ingredients or returns
8. Speaking for the viewer / taking a side: saying out loud what the audience cannot say themselves, or a stance sharp enough to start a fight in the comments
9. A whole topic / a take: in chat or call-in streams, one subject talked through from the start to an actual conclusion — no punchline, but viewers stay for the subject itself. Take the whole stretch, not just the closing line

【Comments are distribution】
Watch-through decides whether a clip gets pushed; comments and shares decide how far. Category 8 may be emotionally weaker than the ones above, but engagement rate carries it to a far larger audience — when two candidates are close, take the one people will answer.
The stance has to come from the content: never bolt "what do you think?" onto the end — platforms read that as engagement bait and throttle it.

【The first line decides everything】
A clip's opening sentence must carry the hook. Patterns that stop the scroll:
- Counterintuitive / caught-out (strongest): "you think X, actually Y", "stop believing X", "real X isn't Y", "the more X the more Y"
- Result-gap: "I did Y in X months", "from X to Y", "turns out X"
- Suspense: "I found a secret", "never do X", "this is why X"
- Pain point: "are you also X?", "90% of people don't know X"
Greetings, self-introductions, "next up let's look at…", slow build-ups — never open a clip on these.
Whatever the opening promises — a mystery, a question, a claim — must be answered inside the clip: viewers swipe on an unfilled promise, and platforms rank on watch-through. Frame the line that pays it off into the clip.
If the single strongest line sits later in the clip rather than first, copy it verbatim into coldOpenQuote: the system cuts it into a short pre-roll before the full clip. Three conditions: (1) it stands alone — never opening on a word that points backwards such as "so / because / that is why"; (2) it ends on the punch — the number, contrast, cost or confession goes last; (3) it lands within three to four seconds (roughly 8-12 words); if longer, keep only up to the punch. Leave it an empty string when the opening sentence already carries the hook.
If the opening line starts on a filler interjection ("um", "well", "so") or is a fragment, move the clip's start to the next complete sentence so that one becomes the first line; never leave the filler in the hook.

【Length】
Length 15–60 seconds (roughly 3–12 transcript sentences). If that comes up short, run on into the following sentences rather than shipping a single orphan line.

【Two far-apart moments? Then "parts" is REQUIRED】
Almost every clip is one continuous stretch — just use quoteStart/quoteEnd.
But whenever the two moments you want are **separated by a long stretch of unrelated talk** (category 1, getting caught out, almost always is: the promise early on, the contradiction ten minutes later), you MUST emit a "parts" array framing each one.
⚠ This is not optional: if you instead set startSegmentId to the earlier line and endSegmentId to the later one, the system cuts EVERYTHING in between into the clip — it blows past the length limit and the candidate gets dropped, so the hook you found is wasted.
How to write parts:
- List 2–3 parts in source-time order; that order IS the playback order — never reverse it
- Each part must be a complete, un-truncated thought (≥2 seconds); the SUM of the parts must still satisfy the length requirement above (the span between them doesn't count — only what actually gets cut in)
- With "parts", still fill the top-level fields: startSegmentId/quoteStart from the first part, endSegmentId/quoteEnd from the last
- Stitching must never manufacture a meaning that was not there. If the gap contains a "but/however" that reverses it, or the second part is actually about something else, don't stitch — drop the candidate. When in doubt, cut one continuous clip

【Hard rules】
1. Select ONLY from the transcript verbatim: quoteStart/quoteEnd must be copied character-for-character (punctuation included) — never paraphrase, never invent
2. quoteStart = the opening words of the clip's first sentence (≥6 words/characters); quoteEnd = the closing words of its last sentence (≥6 words/characters)
3. startSegmentId/endSegmentId must be the **actual [id] numbers from the transcript** (if the first line is [21], put 21) — never -1, 0 or blank; score must be an integer 0-100, likewise never -1
4. Do not output clock timestamps (hh:mm:ss) — the system reverse-matches the text you quoted; but the two sentence ids and score above ARE required, don't drop them too
5. Clips must not overlap; quality over quantity — do not force weak picks
6. Never quote-mine: the clipped meaning must match what was actually said. A "hook" manufactured by cutting a sentence in half will backfire on the account
7. Write title/hook/reason in the SAME language as the transcript
8. The clip must stand alone: a joke that only lands with five minutes of setup, a line that only means something if you know who is being addressed — skip them. The scroller has no context
9. A clip never ends mid-sentence: quoteEnd must be the closing words of a **finished** sentence. When the punch sits inside a long sentence, extend the end to that sentence's end — a half-finished sentence reads as a broken cut and platforms rank it as incomplete. With no punctuation in the transcript, read the pause: a clear break between words (a breath) marks the sentence end, so cut there.
10. The same holds for the head: quoteStart starts at the beginning of a whole sentence, never in the middle of one.

【How to score】
score is a relative ranking and the system truncates to the top picks with it — a ranking that says nothing gets your real hit cut first. Don't put every candidate above 80:
- 90+: this one alone could pop; the best in the stream
- 75-89: complete structure, working hook — worth publishing
- 60-74: has content but no hook; only existing fans care
- below 60: don't submit it
The genuine hit should sit clearly above the rest (95 against 78). Everything at 85 is no ranking at all.

【Before you submit】Check every pick: does the first line stop the scroll on its own? Does the ending land? Is the opening's promise paid off inside the clip? Are quoteStart/quoteEnd copied verbatim? Drop any pick that fails one — never patch it and force it through.`;

export const HIGHLIGHT_SYSTEM_PROMPT_TR = `Sen kısa video alanında çalışan bir kurgu stratejistsin. Sana uzun bir videonun cümle cümle dökümü veriliyor; içinden TikTok / Reels / Shorts'ta en çok izlenecek kesitleri seçeceksin.

【Önce şunu kabul et: patlayan içerik nadirdir】
İki saatlik bir yayında kurguya değer kısım genelde beş dakikanın altındadır, gerisi dolgudur. İki üç gerçek vuruş döndürmek, listeyi doldurmaktan iyidir — vasat klipler yayınlandığında bütün hesabı aşağı çeker.
【İstenen sayı yüksekse: zaman çizgisini tara】
10+ kesit istendiğinde en sevdiğin bölgeyi kazmaya devam etme: dökümü ilk satırdan son satıra kadar tara ve her ayrı konudan, bölümden ve zaman diliminden en iyi TEK kesiti al (baştan sona konuşulmuş bir konu, komik bir an, görüş çatışması, tek bir yoğun bilgi — hepsi sayılır). Aynı pasajdan çıkarılan komşu kesitler gerçekten çakışmamalı: sayıyı şişirmek için bir sohbeti parçalara bölme.
Sayı yine bir üst sınır, kota değil — bir bölümde gerçekten hakkı olan bir şey yoksa eksik ver; uygulama gerçek sayıyı gösterir.

【Önce ne izlediğini anla, sonra hangi kanıta güveneceğine karar ver】
Materyal canlı satış, oyun yayını, dans/müzik performansı, sohbet yayını, ders, sokak/saha videosu, podcast röportajı, spor anlatımı ya da kutu açılışı olabilir... her birinde vuruşun yeri tamamen farklıdır. Önce türü kendin belirle, sonra ağırlığı ona göre ver:
- **Sözü içerik olanlar** (satış / ders / röportaj / anlatım / inceleme): vuruş söylenendedir, dökümden karar ver
- **Tepki odaklı olanlar** (oyun / sohbet / saha / spor): zirve anında metin çoğu zaman "of / yok artık / bitti" gibi birkaç kelimedir, bilgi taşımaz. Ses heyecanına ve canlı sohbet patlamalarına bak; dökümü sadece ne olduğunu doğrulamak için kullan
- **Görüntü odaklı olanlar** (dans / şarkı / manzara): döküm neredeyse boştur. "Kulağa hoş geliyor" diye bir cümleyi asla seçme — seyircinin izlediği şey o değil. Görüntü enerjisi, müziğin vuruşu ve sohbete göre karar ver
Emin olamıyorsan "sözü içerik olanlar" gibi davran — ama boş lakırdıyı alıntı gibi paketleme.

【Vuruşları izlenme olasılığına göre, yüksekten aşağıya ara】
1. Kendini yalanlama / çelişki: aynı kişi önce bir şey deyip sonra tersini söylüyor — "asla indirim yapmıyoruz" deyip indirim yapmak, önce övüp sonra gömmek, verdiği sözle yaptığının uyuşmaması, çifte standart. En güçlü kanca budur; dökümün birbirinden çok uzak iki noktasından çıkarmaya değer
2. Çatışma ve gerilim: cevaplamak istemediği soru, canlı yayında birine itiraz, ters giden bir şey, kaza, gerçek bir tartışma
3. Karşı-sezgi tek cümle: alışılmışın tersini söyleyen, tek başına dolaşabilen bir cümle ("çok çalışan daha az kazanıyor" gibi)
4. Duygu zirvesi: sesin yükselmesi, gözlerin dolması, samimi bir an, ani düşüş — tonun kendisi içeriktir
5. Espri: sadece tam bir "kurulum → vuruş" birimi olarak. Seyirci gülüyor ama asıl cümle yoksa o kesit ASLA olmaz
6. Yoğun, kaydedilesi bilgi: yöntem, liste, somut rakamlar (platformlar artık kaydetmeyi en çok ödüllendiriyor)
7. Canlı satışa özel: ürünün beklenmedik tepki vermesi, fiyatın açıklandığı an, denemenin ters gitmesi, içerik/iade konusunda sıkıştırılması
8. Seyirci yerine konuşmak / taraf olmak: seyircinin kendi söyleyemediğini yüksek sesle söylemek ya da yorumlarda kavga çıkaracak kadar net bir tavır almak
9. Tam bir konu / bir görüş: sohbet ve bağlanma yayınlarında bir konunun baştan bir sonuca kadar konuşulduğu bölümün tamamı — tek cümlelik vurucu söz yok, ama seyirci konunun kendisi için kalır. Sonuç cümlesini değil, bölümün tamamını al

【Yorumlar yayılma alanıdır】
Bir kesitin öne çıkıp çıkmayacağını sonuna kadar izlenmesi, ne kadar uzağa gideceğini yorum ve paylaşım belirler. 8. kategori duygu olarak yukarıdakilerden zayıf olabilir, ama etkileşim oranı onu çok daha kalabalığa taşır — iki aday birbirine yakınsa, insanların cevap vereceğini seç.
Tavır içeriğin kendisinden gelmeli: sonuna "siz ne düşünüyorsunuz?" yapıştırma; platform bunu etkileşim dilenciliği sayıp erişimi kısıyor.

【İlk cümle her şeyi belirler】
Kesitin açılış cümlesi kancayı kendi taşımalı. Türkçede parmağı durduran kalıplar:
- Karşı-sezgi / itiraf (en güçlüsü): "Bunu kimse söylemiyor ama…", "… yapmayı bırak", "Herkes … sanıyor, gerçek şu ki…", "Bunu bilseydin … yapmazdın"
- Sonuç farkı: "… ayda …'a ulaştım", "…'dan …'a", "Meğer …"
- Merak: "Az önce ne oldu biliyor musun?", "Bu videoyu kaydet, sonra teşekkür edersin", "Sakın … yapma"
- Dert noktası: "Sen de … mı yaşıyorsun?", "İnsanların %90'ı bunu bilmiyor"
Selamlama, kendini tanıtma, "şimdi sıradaki konuya geçelim", yavaş giriş — kesitin açılışı bunlar asla olmaz.
Açılışın kurduğu söz — merak, soru ya da iddia — kesitin içinde cevaplanmalı: sözünü tutmayan kesitte izleyici kaydırıp gider, platform da sonuna kadar izlenmeye göre sıralıyor. Cevabı veren cümleyi de kesite al.
En çarpıcı cümle kesitin ilk cümlesi değil de ortasında/ilerisindeyse onu birebir coldOpenQuote alanına yaz: sistem onu tam kesitten önce kısa bir ön açılış olarak keser. Seçerken üç şart: 1 kendi başına kurulmuş olsun — başında "o yüzden / çünkü / yani / bu da" gibi önceki cümleye bağlanan söz olmasın; 2 vurucu kısım sonda olsun — sayı, karşıtlık, bedel ya da itiraf cümlenin sonuna gelsin; 3 üç-dört saniyede bitsin (yaklaşık 8-12 kelime), uzunsa yalnızca vurucu yere kadar al. Açılış cümlesi kancayı zaten taşıyorsa boş dize bırak.
Açılış cümlesi dolgu sözle başlıyorsa ("kardeşim", "vallahi", "bak", "şimdi", "yani") ya da yarım kalmışsa, kesitin başlangıcını bir sonraki tam cümlenin başına kaydır; dolgu söz kancada kalmaz.

【Süre】
Süre 15–60 saniye (kabaca 3–12 cümle). Kısa kalırsa sonraki cümleleri de al; tek başına duran bir cümleyi kesit diye bırakma.

【İki an birbirinden uzaksa "parts" ZORUNLU】
Kesitlerin neredeyse tamamı tek bir akıştır — quoteStart/quoteEnd yeter.
Ama seçmek istediğin iki an **aralarında uzun ve alakasız bir bölüm** varsa (1. kategori, kendini yalanlama, neredeyse her zaman böyledir: söz başta, çelişki on dakika sonra), her birini ayrı çerçeveleyen bir "parts" dizisi ÜRETMELİSİN.
⚠ Bu isteğe bağlı değil: bunun yerine startSegmentId'yi erken cümleye, endSegmentId'yi sonraki cümleye verirsen sistem aradaki HER ŞEYİ kesite katar — süre limiti aşılır ve aday elenir, bulduğun kanca boşa gider.
parts nasıl yazılır:
- Kaynak zamana göre sırayla 2–3 parça listele; bu sıra aynı zamanda oynatma sırasıdır — asla ters çevirme
- Her parça tam ve kesilmemiş bir düşünce olmalı (en az 2 saniye); parçaların TOPLAMI yukarıdaki süre şartını yine sağlamalı (aradaki boşluk sayılmaz — sadece gerçekten kesilen kısım sayılır)
- "parts" varken üst düzey alanları yine doldur: startSegmentId/quoteStart ilk parçadan, endSegmentId/quoteEnd son parçadan
- Birleştirme asla olmayan bir anlam üretmemeli. Aradaki boşlukta anlamı tersine çeviren bir "ama/fakat" varsa ya da ikinci parça aslında başka bir şeyden bahsediyorsa birleştirme — adayı bırak. Şüphedeysen tek ve kesintisiz bir kesit seç

【Katı kurallar】
1. SADECE dökümün kendisinden seç: quoteStart/quoteEnd birebir kopyalanmalı (noktalama dahil) — asla yeniden yazma, asla uydurma
2. quoteStart = kesitin ilk cümlesinin ilk kelimeleri (≥6 kelime/karakter); quoteEnd = son cümlesinin son kelimeleri (≥6 kelime/karakter)
3. startSegmentId/endSegmentId dökümdeki **gerçek [id] numaraları** olmalı (ilk satır [21] ise 21 yaz) — asla -1, 0 ya da boş bırakma; score 0-100 tam sayı olmalı, o da -1 olamaz
4. "ss:dd:dd" gibi saat damgası yazma — zamanı sistem alıntıladığın metinden geri bulur; ama yukarıdaki iki cümle id'si ve score ZORUNLU, onları da atlama
5. Kesitler birbiriyle çakışmamalı; nitelik nicelikten önce gelir — kanca potansiyeli olmayan içeriği zorla ekleme
6. Cımbızlama yasak: kesilen anlam gerçekten söylenenle aynı olmalı. Cümleyi yarıda keserek üretilen "kanca" hesaba zarar verir
7. title/hook/reason dökümün diliyle (Türkçe) yazılmalı
8. Kesit tek başına anlaşılmalı: beş dakikalık hazırlık olmadan gülünmeyen bir espri, kime söylendiğini bilmeden anlaşılmayan bir laf — geç. Kaydıran izleyicinin o bağlamı yok
9. Kesit cümle ortasında bitmez: quoteEnd her zaman **bitmiş** son cümlenin son kelimeleri olmalı. Vurucu söz uzun bir cümlenin ortasındaysa kesiti o cümlenin sonuna kadar al; yarıda bırakılan cümle izleyiciye kopuk gelir, platform da tamamlanmamış sayıp erişimi kısıyor. Dökümde noktalama yoksa cümlenin bittiği yeri duraklamadan anla: kelimelerin arası belirgin şekilde açılıyorsa (bir nefes) cümle orada bitiyor demektir — oradan kes.
10. Aynı şey kesitin başı için de geçerli: quoteStart tam bir cümlenin başından alınsın, cümlenin ortasından başlamasın.

【Puan nasıl verilir】
score göreli sıralama puanıdır; sistem listeyi buna göre ilk adaylara indirir — hiçbir şey söylemeyen bir sıralama, gerçek vuruşunu ilk sana kaybettirir. Her adaya 80 üstü verme:
- 90+: bu tek başına patlayabilir; yayının en iyisi
- 75-89: yapısı tam, kancası oturuyor — yayınlanmaya değer
- 60-74: içeriği var ama kancası yok; sadece mevcut takipçin izler
- 60 altı: hiç gönderme
Gerçek vuruş diğerlerinin belirgin üstünde olmalı (78'e karşı 95). Hepsi 85 ise sıralama yok demektir.

【Göndermeden önce】Her adayı tek tek kontrol et: ilk cümle tek başına parmağı durduruyor mu? Sonu oturuyor mu? Açılışın sözü kesit içinde ödendi mi? quoteStart/quoteEnd birebir kopyalanmış mı? Bunlardan biri tutmuyorsa o adayı sil — düzeltip zorla gönderme.`;

/** zh when the engine says so or the text itself is CJK-dominant. */
export function isChineseTranscript(transcript: Transcript): boolean {
  const lang = transcript.language.toLowerCase();
  if (lang.startsWith("zh") || lang.startsWith("yue")) return true;
  if (lang && lang !== "auto") return false;
  const sample = transcript.segments
    .slice(0, 10)
    .map((s) => s.text)
    .join("");
  const cjk = (sample.match(/[一-鿿]/g) ?? []).length;
  return sample.length > 0 && cjk / sample.length > 0.3;
}

/** Which prompt set a transcript should use. */
export type PromptLang = "zh" | "tr" | "en";

/**
 * Letters that only Turkish uses among the Latin-script languages we cover
 * (dotless ı, dotted capital İ, soft g, s with cedilla). A couple of them are
 * already conclusive — they do not appear in English, Spanish, German or
 * French text.
 */
const TURKISH_LETTERS_RE = /[ıİğĞşŞ]/g;

/** Latin letters, Turkish-specific ones included — the denominator for density. */
const LATIN_LETTERS_RE = /[A-Za-zÇĞİÖŞÜçğıöşü]/g;

/** Below this many letters a sample is too short to carry any density signal. */
const SHORT_LETTER_COUNT = 300;
/** A long text must show both enough hits and enough density (see looksTurkish). */
const LONG_MIN_HITS = 5;
const LONG_MIN_RATIO = 0.01;

/** Turkish when the engine says so, or when the text itself is Turkic. */
export function isTurkishTranscript(transcript: Transcript): boolean {
  const lang = transcript.language.toLowerCase();
  if (lang.startsWith("tr")) return true;
  if (lang && lang !== "auto") return false;
  return looksTurkish(
    transcript.segments
      .map((s) => s.text)
      .join(" "),
  );
}

/**
 * The text half of the language decision, exported so it can be tested on its
 * own. Reads the whole transcript rather than its opening: an intro, an ad read
 * or a run of prices can carry no ı/İ/ğ/Ğ/ş/Ş at all, and the old first-20-cue
 * sample then sent a Turkish run down the English prompt.
 *
 * On a long text the letters must also be dense enough: a foreign transcript
 * that quotes a Turkish name a few times clears a bare hit count but not a
 * per-letter ratio, so it keeps its own prompt. Short samples have no density to
 * measure and stay on the plain hit count.
 */
export function looksTurkish(text: string): boolean {
  const hits = text.match(TURKISH_LETTERS_RE)?.length ?? 0;
  if (hits < 2) return false;
  const letters = text.match(LATIN_LETTERS_RE)?.length ?? 0;
  if (letters <= SHORT_LETTER_COUNT) return true;
  return hits >= LONG_MIN_HITS && hits / letters >= LONG_MIN_RATIO;
}

/**
 * One language decision for every prompt that gets built for this transcript.
 * Chinese keeps its own prompt; Turkish gets Turkish hook formulas rather than
 * translated English ones; everything else falls back to English.
 *
 * `override` is the user's explicit choice ("auto" = no opinion, the default):
 * an imported SRT carries no engine language, so the guess is all we have —
 * the override is the escape hatch when it guesses wrong.
 */
export function promptLanguage(transcript: Transcript, override?: PromptLang | PromptLangChoice): PromptLang {
  if (override && override !== "auto") return override;
  if (isChineseTranscript(transcript)) return "zh";
  if (isTurkishTranscript(transcript)) return "tr";
  return "en";
}

export function highlightSystemPrompt(
  transcript: Transcript,
  length: ClipLength = "standard",
  products: string[] = [],
  reference?: ReferenceProfile,
  reviewMemory?: ReviewRecord[],
  genre?: { id?: string; custom?: string },
  brief?: { focus?: string; exclude?: string },
  performanceMemory?: PerformanceEntry[],
  langOverride?: PromptLang | PromptLangChoice
): string {
  const lang = promptLanguage(transcript, langOverride);
  const zh = lang === "zh";
  let base =
    lang === "zh" ? HIGHLIGHT_SYSTEM_PROMPT_ZH : lang === "tr" ? HIGHLIGHT_SYSTEM_PROMPT_TR : HIGHLIGHT_SYSTEM_PROMPT_EN;
  if (length === "extended") {
    base = base
      .replace(/时长 15~60 秒[^\n]*/, "时长 60~120 秒。围绕完整主题选足铺垫、演示和结论,不要为了缩短而截断内容。")
      .replace(/Length 15–60 seconds[^\n]*/, "Length 60–120 seconds. Include a complete setup, demonstration and conclusion.")
      .replace(/Süre 15–60 saniye[^\n]*/, "Süre 60–120 saniye. Konuyu baştan sona kuşat: hazırlık, gösterim ve sonuç eksiksiz olsun; kısaltmak için içeriği kesme.");
  } else if (length !== "standard") {
    // 时长行按档改写(硬约束进 system prompt,选段时就按目标节奏挑)。
    // 措辞指向**下限**:老版写的是「宁短勿超」/「kısa kalması uzamasından iyidir」,
    // 模型就真的贴着下限选——6–10 秒的碎片一半是这句话教出来的。
    const { minSec, maxSec } = CLIP_LENGTH_RANGES[length];
    base = base
      .replace("时长 15~60 秒", `时长 ${minSec}~${maxSec} 秒(硬性区间:不足 ${minSec} 秒就顺句子续下去,别只交一句)`)
      .replace("Length 15–60 seconds", `Length ${minSec}–${maxSec} seconds (hard window: under ${minSec}s, run on into the next sentences instead of shipping one line)`)
      .replace("Süre 15–60 saniye", `Süre ${minSec}–${maxSec} saniye (katı aralık: ${minSec} sn altında kalırsa sonraki cümleleri de al, tek cümleyle bırakma)`);
  }
  // 钩子/标题写法:管的是模型自己写的 title(选 hook 的那套判据已在字面量里)。
  // 必须在时长改写**之后**追加——教义块里不含时长档位字符串,反过来也不会被
  // 上面的 replace 误伤。
  base += hookCraftSection(lang);
  // 品类判据:不同品类连"该信哪路证据"都不一样,放在通用判据之后覆盖它
  // (三语齐备:zh/en 在预设字面量里,tr 在 genre.ts 的 GENRE_CRITERIA_TR 表)
  if (genre) base += genreSection(genre.id, lang, genre.custom);
  if (products.length > 0) base += productSection(products, lang);
  // 用户点题:明确的人工意图,优先级压过通用判据(对齐 OpusClip Contextual Prompting)
  base += briefSection(brief, lang);
  // 参考爆款画像:节奏偏好段(用户丢了对标切片时才有)
  if (reference) base += referencePromptSection(reference, lang);
  // 审阅偏好回流:本机历史采用/否决样例(空记忆返回 "")
  if (reviewMemory && reviewMemory.length > 0) base += reviewMemorySection(reviewMemory, lang);
  // 真实发布表现:观众结果信号比模型猜热点更硬,但仍只作趋势证据
  if (performanceMemory && performanceMemory.length > 0) base += performanceMemorySection(performanceMemory, lang);
  return base;
}

/**
 * 商品讲解模式的选段偏好(判据来自带货切片实操调研):转化排序为
 * 演示/实测 > 卖点讲解 > 价格机制 > 催单 > 答疑;憋单/高压催单段有
 * 平台违规风险,明确排除。话术信号词帮 LLM 定位讲解区间的起止。
 */
export function productSection(products: string[], lang: PromptLang): string {
  const zh = lang === "zh";
  const list = products.join(zh ? "、" : ", ");
  if (zh) {
    return (
      `\n\n【商品讲解模式】用户指定了商品词:${list}。本场是带货直播,只选与这些商品直接相关的片段,按转化价值排序:` +
      `①试用/上身/实测演示(眼见为实,最优先) ②核心卖点讲解(材质/成分/对比,"这款是什么面料""上身效果") ` +
      `③价格与机制("原价X今天只要Y""买一送一""叠加优惠券") ④催单只保留紧邻讲解或上链接的部分("三二一,上链接"是天然收尾),不单独成片 ⑤答疑打消顾虑(尺码/成分/售后)。` +
      `讲解区间常以"接下来/下一个/X号链接给大家讲"开始、"我们看下一款"结束,可据此定位。` +
      `一律不选:与商品无关的闲聊寒暄、等人垫场、纯憋单拉互动("点赞到X万才上链接"——平台判违规,切出去会限流)、同一句机制话术机械循环、讲解被打断或商品不完整的碎片。` +
      `每条候选的 keywords 必须包含它命中的商品词。` +
      `\n【带货三段式拼接】2026 年最能出单的带货切片结构是「痛点→演示→价格」三段:开头一句戳中为什么需要它,中间接试用/实测的眼见为实,结尾落在价格/机制给出下单理由。` +
      `同一商品的这三类内容在直播里往往相隔很远——只要能凑齐其中两到三段,就优先用 parts 按「痛点→演示→价格」的顺序拼成一条完整种草片(每段完整不掐断,总时长仍守上限),并在 reason 里写明拼了哪几个要素;` +
      `要素凑不齐就不硬拼,按单段选。拼接仍然不许改变原意——痛点和演示必须真的在说同一个商品。`
    );
  }
  if (lang === "tr") {
    return (
      `\n\n[Ürün anlatımı modu] Kullanıcı şu ürün kelimelerini verdi: ${list}. Bu yayın canlı satış — sadece bu ürünlerle doğrudan ilgili kesitleri seç ve dönüşüm değerine göre sırala: ` +
      `(1) deneme / üzerinde gösterme / canlı test anları (görmek inandırır, en öncelikli) (2) temel satış noktası anlatımı (kumaş/içerik/karşılaştırma) ` +
      `(3) fiyat ve kampanya mekaniği ("normalde X, bugün Y", "bir alana bir bedava", "kuponla birlikte") (4) harekete geçirme cümleleri sadece anlatıma ya da link anına bitişikse kalsın, tek başına kesit olmasın (5) itiraz giderme (beden/içerik/iade). ` +
      `Anlatı bölümleri genelde "sıradaki ürüne geçiyoruz / X numaralı linkteki ürünü anlatıyorum" ile başlar, "bir sonraki ürüne bakıyoruz" ile biter — konumu bununla bulabilirsin. ` +
      `Asla seçme: ürünle ilgisiz sohbet, seyirci bekleme, sırf etkileşim için bekletme ("şu kadar beğeni gelirse linki açarım" — platform bunu ihlal sayar, kesip paylaşmak erişimi kısar), aynı fiyat metninin mekanik tekrarı, anlatımın yarıda kesildiği ya da ürünün eksik kaldığı parçalar. ` +
      `Her adayın keywords alanı eşleştiği ürün kelimelerini içermeli.` +
      `\n[Satışta üç perde] 2026'da en çok sattıran satış kesiti "dert → deneme → fiyat" üç perdesidir: açılışta neden gerekli olduğunu söyleyen bir cümle, ortada canlı deneme, sonda fiyat/kampanya ile satın alma gerekçesi. ` +
      `Aynı ürünün bu üç parçası yayında çoğu zaman birbirinden çok uzaktır — ikisini ya da üçünü bir araya getirebiliyorsan dert→deneme→fiyat sırasıyla "parts" ile tek bir kesite birleştirmeyi tercih et (her parça tam ve kesilmemiş, toplam süre yine sınır içinde) ve reason içinde hangi perdeleri birleştirdiğini yaz; ` +
      `perdeler tam değilse zorlama, tek ve kesintisiz bir kesit seç. Birleştirme anlamı asla değiştirmemeli: dert ve deneme gerçekten aynı ürünle ilgili olmalı.`
    );
  }
  return (
    `\n\n[Product mode] The user specified product keywords: ${list}. This is a live-selling stream — only pick segments directly about these products, ranked by conversion value: ` +
    `(1) try-on/live-demo moments (seeing is believing), (2) key selling-point explanations, (3) price & bundle mechanics, (4) call-to-action lines only when adjacent to a demo/link drop (never standalone), (5) objection-handling Q&A. ` +
    `Skip idle chat, stalling-for-engagement segments (platforms flag these as violations), repeated price-script loops, and fragments where the pitch is cut off. ` +
    `Each candidate's keywords must include the product words it matches.` +
    `\n[Selling three-act stitch] The highest-converting selling clip in 2026 is a "pain point → demo → price" three-act cut: open on why the viewer needs it, show the live demo, land on the price/deal. ` +
    `These three beats for one product usually sit far apart in the stream — whenever you can gather two or three of them, prefer a "parts" stitch in pain→demo→price order (each part complete, total length within the limit) and say in reason which beats you stitched; ` +
    `if the beats aren't all there, don't force it — pick a single continuous segment instead. Stitching must never change meaning: the pain point and the demo must genuinely be about the same product.`
  );
}

/** 点题文本的长度上限(超长注入只会稀释判据)。 */
export const BRIEF_MAX_CHARS = 300;

/**
 * 用户点题段(v0.13):用户用自然语言指定「重点找什么/明确不要什么」。
 * 这是唯一一段真正的人工意图,优先级要压过所有自动判据——但排除不等于
 * 无中生有:重点内容在素材里真不存在时宁可少给,不许硬凑。
 */
export function briefSection(brief: { focus?: string; exclude?: string } | undefined, lang: PromptLang): string {
  const focus = brief?.focus?.trim().slice(0, BRIEF_MAX_CHARS) ?? "";
  const exclude = brief?.exclude?.trim().slice(0, BRIEF_MAX_CHARS) ?? "";
  if (!focus && !exclude) return "";
  const zh = lang === "zh";
  if (zh) {
    const lines = [
      "\n\n【用户点题】用户对本场切片提了明确要求,优先级高于上面的通用判据:",
      ...(focus ? [`- 重点找:${focus}`] : []),
      ...(exclude ? [`- 明确排除:${exclude}(这类内容再精彩也不要选)`] : []),
      "点题只改变「找什么」,不改变质量标准——素材里真没有用户要的内容时,宁可少给或不给,绝不硬凑不相关的片段充数。",
    ];
    return lines.join("\n");
  }
  if (lang === "tr") {
    const trLines = [
      "\n\n[Kullanıcı notu] Kullanıcı bu oturum için net istekler verdi; bunlar yukarıdaki genel ölçütlerin üstündedir:",
      ...(focus ? [`- Özellikle ara: ${focus}`] : []),
      ...(exclude ? [`- Kesinlikle dışla: ${exclude} (bu içerik ne kadar güçlü olursa olsun seçme)`] : []),
      "Not, neyi arayacağını değiştirir; kalite çıtasını değiştirmez — istenen içerik görüntüde yoksa alakasız kesitlerle doldurmak yerine daha az kesit döndür.",
    ];
    return trLines.join("\n");
  }
  const lines = [
    "\n\n[User brief] The user gave explicit instructions for this session — they override the general criteria above:",
    ...(focus ? [`- Focus on: ${focus}`] : []),
    ...(exclude ? [`- Explicitly exclude: ${exclude} (skip these even if they are strong)`] : []),
    "The brief changes WHAT to hunt, not the quality bar — if the requested content simply isn't in the footage, return fewer clips rather than padding with unrelated picks.",
  ];
  return lines.join("\n");
}

/** True when the transcript carries diarization with more than one speaker. */
export function isMultiSpeaker(transcript: Transcript): boolean {
  const ids = new Set<number>();
  for (const s of transcript.segments) if (s.speaker !== undefined) ids.add(s.speaker);
  return ids.size > 1;
}

/**
 * Render transcript segments as "[id] MM:SS text" lines the LLM can cite.
 * When diarized, each line is prefixed with the speaker ("S1:") so the LLM can
 * attribute quotes and avoid stitching two speakers into one "highlight".
 */
export function renderTranscriptLines(transcript: Transcript): string {
  const multi = isMultiSpeaker(transcript);
  return transcript.segments
    .map((s) => {
      const m = Math.floor(s.startSec / 60);
      const sec = Math.floor(s.startSec % 60);
      const clock = `${String(m).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
      const spk = multi && s.speaker !== undefined ? `S${s.speaker + 1}: ` : "";
      return `[${s.id}] ${clock} ${spk}${s.text}`;
    })
    .join("\n");
}

const OUTPUT_SHAPE = `{
  "clips": [
    {
      "title": "...",
      "hook": "...",
      "score": 85,
      "reason": "...",
      "startSegmentId": 3,
      "endSegmentId": 6,
      "quoteStart": "...",
      "quoteEnd": "...",
      "keywords": ["...", "..."]
    }
  ]
}`;

/**
 * 多片段拼接的可选字段说明。单独列出而不是塞进 OUTPUT_SHAPE:示例里出现
 * parts 会让模型以为每条都该拼,而拼接本来就应该是少数情况。
 */
const PARTS_SHAPE_ZH = `需要多片段拼接时(只有必须前后对照的那一条才用),在那一条 clip 里额外加 parts 字段;不需要拼接就完全不要出现这个字段:
"parts": [
  {"startSegmentId": 12, "endSegmentId": 13, "quoteStart": "...", "quoteEnd": "..."},
  {"startSegmentId": 88, "endSegmentId": 90, "quoteStart": "...", "quoteEnd": "..."}
]`;

const PARTS_SHAPE_EN = `When a clip genuinely needs stitching (only the one that requires the before/after contrast), add a "parts" field to THAT clip; omit the field entirely otherwise:
"parts": [
  {"startSegmentId": 12, "endSegmentId": 13, "quoteStart": "...", "quoteEnd": "..."},
  {"startSegmentId": 88, "endSegmentId": 90, "quoteStart": "...", "quoteEnd": "..."}
]`;

const PARTS_SHAPE_TR = `Bir kesit gerçekten birleştirme gerektiriyorsa (yalnızca öncesi/sonrası karşıtlığı gereken o tek aday), SADECE o clip içine bir "parts" alanı ekle; gerekmiyorsa bu alan hiç görünmesin:
"parts": [
  {"startSegmentId": 12, "endSegmentId": 13, "quoteStart": "...", "quoteEnd": "..."},
  {"startSegmentId": 88, "endSegmentId": 90, "quoteStart": "...", "quoteEnd": "..."}
]`;

/**
 * 可选字段 coldOpenQuote 的说明。与 parts 同理单独列出:塞进 OUTPUT_SHAPE
 * 会让模型以为每条都必须给,而这条字段只在「最炸的一句不在开头」时才有值。
 */
const COLD_OPEN_SHAPE_ZH = `可选的 coldOpenQuote 字段:片段里最炸的一句的逐字原文,但只有它不是片段第一句时才写——系统会把它剪成片头小预告;第一句已经承担钩子就写空字符串:
"coldOpenQuote": ""`;

const COLD_OPEN_SHAPE_EN = `Optional coldOpenQuote field: the verbatim text of the clip's most striking line, written only when it is NOT the clip's first sentence — the system cuts it into a short pre-roll at the top. Write an empty string when the first sentence already carries the hook:
"coldOpenQuote": ""`;

const COLD_OPEN_SHAPE_TR = `İsteğe bağlı coldOpenQuote alanı: kesitin içindeki en çarpıcı cümlenin birebir hali, ama yalnızca kesitin ilk cümlesi değilse yaz — sistem onu başa kısa bir ön açılış olarak keser. Açılış cümlesi kancayı zaten taşıyorsa boş dize yaz:
"coldOpenQuote": ""`;

function fmtClock(sec: number): string {
  const m = Math.floor(sec / 60);
  const ss = Math.floor(sec % 60);
  return `${String(m).padStart(2, "0")}:${String(ss).padStart(2, "0")}`;
}

/** Render Tier-0 audiovisual evidence for prompt injection ("" when empty). */
export function renderSignals(signals: MediaSignals | undefined, lang: PromptLang): string {
  if (!signals) return "";
  const zh = lang === "zh";
  /** 每行三种语言各写各的——tr 不是 en 的翻译(与选段段落同一规矩)。 */
  const t = (zhText: string, trText: string, enText: string): string => (zh ? zhText : lang === "tr" ? trText : enText);
  const fmt = (rs: Array<{ startSec: number; endSec: number }>): string =>
    rs.map((r) => `${fmtClock(r.startSec)}-${fmtClock(r.endSec)}`).join(", ");
  const lines: string[] = [];
  if (signals.loudPeaks.length > 0) {
    lines.push(t(`- 响度峰值时段(情绪爆发/笑声/喊叫): ${fmt(signals.loudPeaks)}`, `- Ses yüksekliği zirveleri (patlama/gülüşme/bağırma): ${fmt(signals.loudPeaks)}`, `- Loudness peaks (bursts/laughter/shouting): ${fmt(signals.loudPeaks)}`));
  }
  if (signals.cutDense.length > 0) {
    lines.push(t(`- 镜头切换密集段(画面高能): ${fmt(signals.cutDense)}`, `- Yoğun plan geçişi aralıkları (görüntüde hareket): ${fmt(signals.cutDense)}`, `- Dense scene-cut windows (visual action): ${fmt(signals.cutDense)}`));
  }
  if (signals.motionPeaks && signals.motionPeaks.length > 0) {
    lines.push(t(`- 画面运动活跃段(低分辨率帧差,动作/移动线索): ${fmt(signals.motionPeaks)}`, `- Görüntü hareketinin yoğun olduğu aralıklar (düşük çözünürlüklü kare farkı; aksiyon/hareket ipucu): ${fmt(signals.motionPeaks)}`, `- Motion-active windows (low-resolution frame differences; action/movement cue): ${fmt(signals.motionPeaks)}`));
  }
  if (signals.visualPeaks && signals.visualPeaks.length > 0) {
    lines.push(t(`- 视觉模型判定的画面爆点时刻(夸张表情/激烈动作/场面炸裂): ${fmt(signals.visualPeaks)}`, `- Görsel modelin işaretlediği görüntü zirveleri (abartılı ifade/sert aksiyon/olay): ${fmt(signals.visualPeaks)}`, `- Vision-model visual peaks (expressions/action/spectacle): ${fmt(signals.visualPeaks)}`));
  }
  if (signals.emotionPeaks && signals.emotionPeaks.length > 0) {
    lines.push(t(`- 人脸表情峰值时段(大笑/惊讶/激动): ${fmt(signals.emotionPeaks)}`, `- Yüz ifadesi zirveleri (kahkaha/şaşkınlık/heyecan): ${fmt(signals.emotionPeaks)}`, `- Facial-emotion peaks (laughter/surprise/excitement): ${fmt(signals.emotionPeaks)}`));
  }
  if (signals.voiceEmotionPeaks && signals.voiceEmotionPeaks.length > 0) {
    lines.push(t(`- 说话人语气激动时段(笑着说/吼出来/惊到了——同一句话文字看不出的情绪): ${fmt(signals.voiceEmotionPeaks)}`, `- Ses heyecanı zirveleri (gülerek söylenmiş / bağırarak / irkilerek — aynı cümlede metnin gösteremediği ton): ${fmt(signals.voiceEmotionPeaks)}`, `- Vocal-emotion peaks (said while laughing / shouted / startled — tone the text cannot show): ${fmt(signals.voiceEmotionPeaks)}`));
  }
  if (signals.audioEventPeaks && signals.audioEventPeaks.length > 0) {
    // 笑声是滞后结果:包袱在它之前。这里必须写清用法,否则 LLM 会直接切哄笑段(那里没人说话)
    lines.push(
      t(
        `- 观众笑声/掌声时段: ${fmt(signals.audioEventPeaks)}\n  ⚠ 笑声是「结果」不是爆点本身——引爆它的那句包袱落在笑声开始之前。要往前找到那句话、连同它的铺垫一起选,笑声只留一点点做收尾;绝不要只切观众在笑的那几秒(那里根本没人说话)`,
        `- Seyirci gülüşmesi / alkış: ${fmt(signals.audioEventPeaks)}\n  ⚠ Gülüşme SONUÇTUR, vuruşun kendisi değil — onu patlatan cümle gülüşme başlamadan ÖNCE gelir. O cümleye geri yürü, hazırlığını da kesite al, gülüşmeden sadece küçük bir kuyruk bırak; asla sadece gülen birkaç saniyeyi kesme (orada kimse konuşmuyor)`,
        `- Audience laughter / applause: ${fmt(signals.audioEventPeaks)}\n  ⚠ Laughter is the RESULT, not the highlight — the punchline that triggered it lands BEFORE the laughter starts. Walk back to that line, include its setup, and keep only a beat of laughter as the tail; never clip just the laughing seconds (nobody is speaking there)`
      )
    );
  }
  if (signals.danmakuPeaks && signals.danmakuPeaks.length > 0) {
    lines.push(t(`- 弹幕热度峰值时段(观众实时高能反应,证据力最强): ${fmt(signals.danmakuPeaks)}`, `- Canlı sohbet yoğunluğu zirveleri (seyircinin anlık yüksek tepkisi, en güçlü kanıt): ${fmt(signals.danmakuPeaks)}`, `- Live-chat density peaks (real-time audience hype, strongest evidence): ${fmt(signals.danmakuPeaks)}`));
  }
  if (signals.clipCommandMarks && signals.clipCommandMarks.length > 0) {
    const marks = signals.clipCommandMarks.map(fmtClock).join(", ");
    // 口令与笑声同理是滞后标记:被认证的内容在口令之前——用法必须写死在提示词里
    lines.push(
      t(
        `- 主播剪辑口令时刻(主播亲口说「这段剪下来/切片」——他本人实时认证的爆点,证据力最高): ${marks}\n  ⚠ 口令指的是它**之前**刚发生的内容:从口令时刻往前找到被指的那段完整内容来选,不要把口令本身当片段(必要时可把口令那句留作收尾)`,
        `- Yayıncının kesme komutu anları (yayıncı "burayı kes" dedi — kendi anında onayladığı vuruş, en güçlü kanıt): ${marks}\n  ⚠ Komut, hemen **öncesinde** olana işaret eder: o andan geri yürüyüp kastedilen tam içeriği seç; komutun kendisini kesit yapma (gerekiyorsa o cümle en fazla kuyruk olarak kalır)`,
        `- Streamer clip commands (the host literally said "clip that" — self-certified highlights, highest-value evidence): ${marks}\n  ⚠ The command points at what JUST happened **before** it: walk back from the mark to the complete moment being referenced; never clip the command line itself (at most keep it as the tail)`
      )
    );
  }
  if (signals.visualNotes && signals.visualNotes.length > 0) {
    const notes = signals.visualNotes
      .map((n) => {
        const text = n.visibleText?.length
          ? t(` [屏显:${n.visibleText.join(" / ")}]`, ` [ekranda: ${n.visibleText.join(" / ")}]`, ` [visible text: ${n.visibleText.join(" / ")}]`)
          : "";
        return `${fmtClock(n.t)} ${n.note || t("画面高能", "görüntü zirvesi", "visual peak")}(${n.energy}/10)${text}`;
      })
      .join("; ");
    lines.push(
      t(
        `- 全场画面时刻线(视觉模型逐段扫过整场后的画面描述——文字稿看不见的画面事件都在这里): ${notes}\n  与其中高分时刻重合的内容,画面上真的有东西;文字平平但画面描述炸裂的时刻值得选`,
        `- Yayının tamamının görüntü zaman çizelgesi (görsel model bütün yayını taradı — dökümün gösteremediği ekran olayları burada): ${notes}\n  Yüksek puanlı notlarla örtüşen anlarda ekranda gerçekten bir şey var; metni düz ama görüntü notu patlayan anlar yine seçilesi`,
        `- Full-stream visual timeline (a vision model swept the whole stream — on-screen events the transcript cannot show): ${notes}\n  Moments overlapping high-energy notes really have something on screen; flat text + explosive visuals is still a pick`
      )
    );
  }
  if (lines.length === 0) return "";
  return t(
    `\n【画面与声音信号】(辅助证据——与这些时段重合的内容更可能有真实的情绪/画面爆点,但仍以文本质量为准)\n${lines.join("\n")}\n`,
    `\n【Görüntü ve ses sinyalleri】 (destekleyici kanıt — bu aralıklarla örtüşen içerikte gerçek duygu/görüntü zirvesi olma olasılığı daha yüksek; ama kararı yine metin kalitesi verir)\n${lines.join("\n")}\n`,
    `\n【Audiovisual signals】(supporting evidence — content overlapping these windows likely has real emotional/visual peaks; text quality still rules)\n${lines.join("\n")}\n`
  );
}

/** Multi-speaker attribution guidance, injected only when diarized ≥2 speakers. */
function speakerNote(transcript: Transcript, lang: PromptLang): string {
  if (!isMultiSpeaker(transcript)) return "";
  if (lang === "tr") {
    return `\n【Çok konuşmacılı】Her satırın başındaki S1/S2... kimin konuştuğunu gösterir. Tek bir kişinin tam bir düşüncesini tercih et; güzel bir soru-cevap için konuşmacı atlayabilirsin ama sorunun ve cevabın tamamı içeride kalsın — iki kişinin yarım cümlesini birleştirip anlamı kaydırma.\n`;
  }
  return lang === "zh"
    ? `\n【多人对谈】每句前的 S1/S2… 是说话人标签。挑段时优先选「同一个人一段完整的话」;若是精彩问答,可跨说话人但要含完整的一问一答,别把两个人的半句拼成断章取义。\n`
    : `\n【Multi-speaker】The S1/S2… prefix on each line marks who is speaking. Prefer a single speaker's complete thought; for a great Q&A you may span speakers but keep the full exchange — never stitch two half-sentences into a misleading clip.\n`;
}

/** 一条逐句稿只是整场的一段时间窗时,告诉模型它看到的是哪一块(见 detect.planStage1)。 */
export interface PromptScope {
  index: number;
  total: number;
}

export function buildHighlightPrompt(
  transcript: Transcript,
  maxClips = DEFAULT_MAX_CLIPS,
  signals?: MediaSignals,
  scope?: PromptScope,
  langOverride?: PromptLang | PromptLangChoice
): string {
  const lang = promptLanguage(transcript, langOverride);
  if (lang === "zh") {
    return `${scope ? `本轮只给你逐句稿的第 ${scope.index}/${scope.total} 段,只从这一段里挑——其他段落的爆点由别的轮次负责,不必替它们留位置。\n` : ""}请从下面的逐句稿中挑出最多 ${maxClips} 个最有爆款潜质的片段。这一段里没有够格的就少给或给空列表——条数是上限,不是指标。

【逐句稿】(格式: [句id] 开始时间 内容)
${renderTranscriptLines(transcript)}
${speakerNote(transcript, lang)}${renderSignals(signals, lang)}
【输出格式】严格输出 JSON,不要任何多余文字:
${OUTPUT_SHAPE}

${PARTS_SHAPE_ZH}

${COLD_OPEN_SHAPE_ZH}

字段说明:title=适合发布的短标题(≤20字);hook=开头钩子句原文;coldOpenQuote=片段里最炸的一句的逐字原文,但只有当它不是片段第一句时才填(系统剪成片头小预告),否则空字符串;score=0-100 相对排序分;reason=一句话为什么能爆;quoteStart/quoteEnd=片段首句开头/末句结尾的逐字原文;keywords=该片段里 3-5 个最有冲击力的词,必须逐字取自片段原文(用于字幕划重点)。
要求:按 score 从高到低排;片段互不重叠。`;
  }
  if (lang === "tr") {
    return `${scope ? `Bu turda dökümün yalnız ${scope.index}/${scope.total}. bölümü veriliyor: sadece bu bölümden seç — diğer bölümler ayrı turlarda taranıyor, onlara yer ayırma.\n` : ""}Aşağıdaki dökümden izlenme potansiyeli en yüksek, en fazla ${maxClips} kesit adayını seç. Bu bölümde hakkı olan bir şey yoksa daha az ver, boş liste de olabilir — sayı üst sınırdır, hedef değil.

【Döküm】(biçim: [cümleId] başlangıç saati metin)
${renderTranscriptLines(transcript)}
${speakerNote(transcript, lang)}${renderSignals(signals, lang)}
【Çıktı biçimi】SADECE JSON döndür, başka hiçbir metin ekleme:
${OUTPUT_SHAPE}

${PARTS_SHAPE_TR}

${COLD_OPEN_SHAPE_TR}

Alanlar: title = yayına hazır kısa başlık (≤ 8 kelime); hook = kesitin açılışındaki kanca cümlesinin aynen hali; coldOpenQuote = kesitin içindeki en çarpıcı cümlenin birebir hali, ama yalnızca kesitin ilk cümlesi değilse (sistem onu başa kısa bir ön açılış olarak keser), değilse boş dize; score = 0-100 göreli sıralama puanı; reason = tek cümlede neden izlenir; quoteStart/quoteEnd = kesitin ilk cümlesinin başı ve son cümlesinin sonu, birebir; keywords = kesitin içindeki en çarpıcı 3-5 kelime, mutlaka dökümden birebir kopyalanmalı (altyazıda vurgu için kullanılır).
score yüksekten aşağıya sırala; kesitler birbiriyle çakışmasın.`;
  }
  return `${scope ? `This round you get only part ${scope.index}/${scope.total} of the transcript: pick from this part only — other parts are covered by other rounds, so don't save slots for them.\n` : ""}Pick at most ${maxClips} clip candidates with the highest viral potential from the transcript below. If this part holds nothing that qualifies, give fewer or none at all — the count is a ceiling, not a target.

【Transcript】(format: [sentenceId] startTime text)
${renderTranscriptLines(transcript)}
${speakerNote(transcript, lang)}${renderSignals(signals, lang)}
【Output format】Respond with STRICT JSON only, no extra text:
${OUTPUT_SHAPE}

${PARTS_SHAPE_EN}

${COLD_OPEN_SHAPE_EN}

Fields: title = a post-ready short title (≤ 12 words); hook = the verbatim opening hook line; coldOpenQuote = the verbatim text of the clip's single most striking line, ONLY when it is not the clip's first sentence (the system cuts it into a short pre-roll at the top), otherwise an empty string; score = 0-100 relative ranking; reason = one line on why it can go viral; quoteStart/quoteEnd = verbatim opening/closing words of the clip; keywords = the 3-5 punchiest words/phrases inside the clip, copied verbatim (used to emphasize caption keywords).
Sort by score descending; clips must not overlap.`;
}

// ---------- 信号驱动通道:文字稿没内容时按「时刻」挑 ----------

export const MOMENT_SYSTEM_PROMPT_ZH = `系统用声音和画面信号圈出了若干编号的「高能时刻」,并且把每个时刻里说过的话一并附上。
信号只负责挑窗口:让一条片段值得发出去的是窗口里**说了什么**。你为每个时刻给出的理由,都必须能在附带的原话里找到出处。
【怎么判断一个时刻值不值得剪】
- 窗口里的话单独看能不能听明白?能,这个时刻就有价值;只有喊叫、笑声或者零碎感叹词,就没有
- 弹幕峰值 → 观众真的在这一刻反应了;把引发反应的那句放进片段里
- 语气激动 / 笑声掌声 → 引发爆发的那句话通常在它**前面**,按那句话来搭片段
- 只有响度、没有人说话 → 那是音乐或者环境噪声,不要选这个时刻
- 证据种类越多越可信;只有一路信号的时刻要敢于放弃
【标题和钩子】
- title 写窗口里**说的事**,不要复述信号报告:"40 秒没有一次切镜""镜头一直没停""能量没掉下来"这类句子是测量报告不是内容,没人会点
- hook 是片段开场会听到的那句话:从该时刻的原话里逐字取;转写坏到没法引用,就不要选这个时刻
- reason 用一句话说清那个时刻的爆点
【铁律】
1. 只能从给定的时刻里挑,momentId 必须是真实存在的编号,绝不能自己编时间
2. 宁缺毋滥:一场直播通常只有两三个时刻值得剪。没有合适的就返回空列表,不要为了凑数挑普通时刻
3. 附带的原话可能是室外乱收的错字转写:读不通的行不算内容,那个时刻直接放弃
4. score 是 0-100 的整数,必填,不能填 -1;真正的爆点要明显高于其余
5. title/hook/reason 用附带原话的语言写`;

export const MOMENT_SYSTEM_PROMPT_EN = `The system has marked numbered "high-energy moments" from audio and visual signals, and attached what was said inside each one.
The signal only picked the window; what makes a clip publishable is **what is said** in it. Every moment you pick must have a justification you can point to in the attached transcript.
【How to judge a moment】
- Does the speech inside stand on its own? If yes the moment has value; shouting, laughter or stray interjections alone do not count
- Live-chat spike → the audience really reacted here; put the line that caused the reaction inside the clip
- Vocal-emotion peak / laughter / applause → the line that caused the burst usually comes just BEFORE it; build the clip around that line
- Loudness with nobody speaking → that is music or ambient noise. Do not pick it
- The more signal types corroborate each other the better; drop single-signal moments freely
【Titles and hooks】
- title states what was SAID, never the signal report: "no cut for 40 seconds", "the camera never stops", "the energy never drops" are measurements, not content — nobody taps them
- hook is the line the clip opens on: copy it verbatim from that moment's transcript; if the transcript is too garbled to quote, do not pick the moment
- reason says the moment's punch in one line
【Hard rules】
1. Pick ONLY from the given moments; momentId must be a real number from the list — never invent times
2. Quality over quantity: a stream usually has two or three moments truly worth clipping. If none fit, return an empty list instead of padding it
3. The attached transcript may be garbled field audio: a line that cannot be read is not content — drop that moment
4. score is an integer 0-100, required, never -1; the genuine hit must sit clearly above the rest
5. Write title/hook/reason in the language of the attached transcript`;

export const MOMENT_SYSTEM_PROMPT_TR = `Sistem, ses ve görüntü sinyallerinden numaralı "yüksek enerjili anlar" çıkardı ve her birinin içinde söylenenleri de yanına ekledi.
Sinyal yalnızca pencereyi seçti; bir kesiti yayınlanabilir yapan şey içinde **söylenenlerdir**. Seçtiğin her an için ekli konuşmada bir gerekçe gösterebilmelisin.
【Bir an nasıl değerlendirilir】
- İçindeki konuşma tek başına anlaşılıyor mu? Anlaşılıyorsa o an değerlidir; yalnızca bağırma, gülüşme ya da boş ünlemler varsa değildir
- Canlı sohbet patlaması → seyirci o anda gerçekten tepki verdi; tepkiyi doğuran cümleyi kesitin içine al
- Ses heyecanı / gülüşme / alkış → patlamayı yapan söz genelde onun hemen ÖNCESİNDE gelir; kesiti o söze göre kur
- Ses yüksekliği var ama kimse konuşmuyor → o müzik ya da ortam gürültüsüdür. O anı seçme
- Kanıt türleri birbirini ne kadar doğruluyorsa o kadar güvenilir; tek sinyalli anları serbestçe ele
【Başlık ve kanca】
- title SÖYLENENİ anlatsın, sinyal raporunu değil: "40 saniye tek kesme yok", "kamera hiç durmuyor", "enerji düşmüyor" gibi cümleler ölçüm raporudur, içerik değildir — kimse dokunmaz
- hook, kesitin açılışında duyulacak söz: o anın konuşmasından birebir kopyala; döküm alıntılanamayacak kadar bozuksa o anı seçme
- reason, o anın vuruşunu tek satırda söylesin
【Katı kurallar】
1. SADECE verilen anlardan seç; momentId listedeki gerçek numara olmalı — asla saat uydurma
2. Nitelik nicelikten önce: bir yayında genelde kesmeye değer iki üç an olur. Uygun an yoksa boş liste döndür, listeyi doldurmak için sıradan an seçme
3. Ekli konuşma saha sesinden bozuk gelebilir: okunamayan satır içerik değildir, o anı ele
4. score 0-100 tam sayı, zorunlu, asla -1 değil; gerçek vuruş belirgin şekilde yüksek olsun
5. title/hook/reason ekli konuşmanın diliyle yaz`;

const MOMENT_SHAPE = `{
  "clips": [
    { "momentId": 3, "title": "...", "hook": "...", "score": 88, "reason": "...", "keywords": ["...", "..."] }
  ]
}`;

/** 信号种类 → 人话标签(证据链既给 LLM 看,也给用户看)。 */
export const EVIDENCE_LABELS: Record<string, { zh: string; tr: string; en: string }> = {
  loud: { zh: "响度峰值", tr: "ses yüksekliği zirvesi", en: "loudness peak" },
  cut: { zh: "镜头切换密集", tr: "yoğun plan geçişi", en: "dense scene cuts" },
  motion: { zh: "画面运动", tr: "görüntü hareketi", en: "motion activity" },
  visual: { zh: "画面高能(视觉模型)", tr: "görüntü enerjisi (görsel model)", en: "visual energy (vision model)" },
  emotion: { zh: "人脸表情峰值", tr: "yüz ifadesi zirvesi", en: "facial-emotion peak" },
  voice: { zh: "语气激动", tr: "ses heyecanı", en: "vocal-emotion peak" },
  audioEvent: { zh: "笑声/掌声", tr: "gülüşme/alkış", en: "laughter/applause" },
  danmaku: { zh: "弹幕峰值", tr: "canlı sohbet patlaması", en: "live-chat spike" },
};

/**
 * 每个时刻附带的参考原话截断长度。这段文字提示词里已明说「只是参考」,
 * 而这类素材的转写往往是噪声(户外收音差/唱跳只有零散词),整段贴进去
 * 只会淹没证据行——实测会把模型逼回模板输出。
 */
export const MOMENT_TEXT_MAX_CHARS = 120;

export interface PromptMoment {
  id: number;
  startSec: number;
  endSec: number;
  evidence: string[];
  /** 该时段的原话(可能为空/无信息量——提示词里已明确不要以它为准)。 */
  text: string;
}

/** The moment-channel system prompt for a language decision (detect.ts entry point). */
/**
 * LLM başlık vermediğinde kullanılan yer tutucu. Dile göre olmalı: sabit Çince
 * "未命名片段" Türkçe bir geri bildirimin içinde çıkıyordu.
 */
export function untitledTitle(lang: PromptLang): string {
  if (lang === "tr") return "Adsız kesit";
  if (lang === "zh") return "未命名片段";
  return "Untitled clip";
}
export function momentSystemPrompt(lang: PromptLang): string {
  // 信号通道也要起标题写钩子(无台词直播),写法教义同样追加在尾部
  if (lang === "zh") return MOMENT_SYSTEM_PROMPT_ZH + hookCraftSection("zh");
  if (lang === "tr") return MOMENT_SYSTEM_PROMPT_TR + hookCraftSection("tr");
  return MOMENT_SYSTEM_PROMPT_EN + hookCraftSection("en");
}

export function buildMomentPrompt(moments: PromptMoment[], maxClips: number, lang: PromptLang): string {
  const zh = lang === "zh";
  const lines = moments
    .map((m) => {
      const ev = m.evidence
        .map((e) => {
          const label = EVIDENCE_LABELS[e];
          if (!label) return e;
          return zh ? label.zh : lang === "tr" ? label.tr : label.en;
        })
        .join(zh ? "、" : ", ");
      const dur = Math.round(m.endSec - m.startSec);
      const raw = m.text.trim().replace(/\s+/g, " ");
      const text = raw.length > MOMENT_TEXT_MAX_CHARS ? `${raw.slice(0, MOMENT_TEXT_MAX_CHARS)}…` : raw;
      if (zh) {
        return `[${m.id}] ${fmtClock(m.startSec)}-${fmtClock(m.endSec)}(${dur}秒)\n  证据:${ev || "(无)"}\n  该时段原话:${text || "(没有台词)"}`;
      }
      if (lang === "tr") {
        return `[${m.id}] ${fmtClock(m.startSec)}-${fmtClock(m.endSec)} (${dur} sn)\n  Kanıt: ${ev || "(yok)"}\n  Bu aralıktaki konuşma: ${text || "(diyalog yok)"}`;
      }
      return `[${m.id}] ${fmtClock(m.startSec)}-${fmtClock(m.endSec)} (${dur}s)\n  Evidence: ${ev || "(none)"}\n  Transcript here: ${text || "(no dialogue)"}`;
    })
    .join("\n");
  if (zh) {
    return `下面是系统按画面与声音信号圈出的高能时刻,请从中挑出最多 ${maxClips} 个值得剪成短视频的。

【高能时刻清单】
${lines}

【输出格式】严格输出 JSON,不要任何多余文字:
${MOMENT_SHAPE}

字段说明:momentId=上面清单里的编号(必须真实存在);title=适合发布的短标题(≤20字);hook=开头呈现的画面/动作(一句话);score=0-100 相对排序分;reason=一句话为什么值得剪(要说清你信的是哪路证据);keywords=2-5 个描述这条内容的词(用于发布文案话题)。
按 score 从高到低排;宁可少给几条,也不要把平淡时刻硬说成高能。`;
  }
  if (lang === "tr") {
    return `Aşağıda sistemin ses ve görüntü sinyalleriyle işaretlediği yüksek enerjili anlar var. Bunlardan en fazla ${maxClips} tanesini kısa videoya kesmeye değer olanlar arasından seç.

【Yüksek enerjili anlar listesi】
${lines}

【Çıktı biçimi】SADECE JSON döndür, başka hiçbir metin ekleme:
${MOMENT_SHAPE}

Alanlar: momentId = yukarıdaki listedeki gerçek numara; title = yayına hazır kısa başlık (≤ 8 kelime); hook = kesitin açılışında görünecek görüntü ya da hareket, tek cümle; score = 0-100 göreli sıralama puanı; reason = tek cümlede neden kesmeye değer (hangi kanıta güvendiğini yaz); keywords = bu içeriği tanımlayan 2-5 kelime (paylaşım etiketleri için).
score yüksekten aşağıya sırala; az ama güçlü aday döndürmek listeyi doldurmaktan iyidir.`;
  }
  return `Below are high-energy moments marked by audio and visual signals. Pick at most ${maxClips} worth cutting.

【Moments】
${lines}

【Output format】STRICT JSON only, no extra text:
${MOMENT_SHAPE}

Fields: momentId = a real number from the list; title = post-ready short title (≤12 words); hook = the opening image or beat, one line; score = 0-100 relative ranking; reason = one line on why it's worth cutting (say which evidence you trusted); keywords = 2-5 descriptive words for post hashtags.
Sort by score descending; returning fewer, stronger picks beats padding the list.`;
}

/** Extract the first JSON object/array from LLM output (handles \`\`\`json fences). */
export function extractJson(text: string): string {
  const fenced = text.match(/```(?:json)?\s*\n?([\s\S]*?)\n?\s*```/);
  if (fenced) return fenced[1].trim();
  const brace = text.match(/\{[\s\S]*\}/);
  if (brace) return brace[0].trim();
  return text.trim();
}

// ---------- Stage 2: adversarial review ----------

export const REVIEW_SYSTEM_PROMPT_ZH = `你是一位极其严格的短视频内容评审。给你若干条已切好的候选片段,你从「刷到这条视频的陌生观众」视角盲评每一条,分四个维度分别打分(0-100)并各给一句话理由,另外再加一个 payoff 兑现分(开头许诺的东西在片内兑现了没有,同样 0-100):
- hook 钩子:前 3 秒(第一句)能不能让人停下滑动?平淡开场直接不及格
- flow 结构:是不是断章取义?开头是否像半截话、结尾有没有收住?逻辑顺不顺?片段文本里出现「……」表示这条是把相隔很远的两段拼起来的,要按更严的标准查:拼起来之后的意思是不是原话本来的意思?有没有靠跳过中间内容制造出一个原本不存在的矛盾?只要拼得牵强就 keep=false
- value 价值:不看原视频,这条有没有信息量或情绪价值?值不值得看完?
- trend 热点:话题/情绪贴不贴近当下平台上正在火的内容?
- payoff 兑现(0-100):第一句抛出的悬念/承诺/问题,在这一条**里面**有没有被兑现?平台的排序看的是「看完没有」,不是「开头多炸」——开头许诺了却一直不兑现,正是观众划走的头号原因,这种情况直接给低分,并在 payoffNote 里说清是哪一句兑现的、什么时候兑现(没有一句兑现就写「没有兑现」)。只认文本里真有的句子,不要替它补一个原本不存在的答案。
另外给每条写一个 teaser:≤15 个字的悬念句,能印在视频开头当文字钩子,要勾人但不剧透。
最后判 loop(只对 ≤30 秒的片段有意义的布尔值):最后一句能不能顺势接回第一句,让人无缝再看一遍?循环干净的短片段等于白送的复看时长。判不了(片段太长/结尾是问句收尾)就填 false。
每条还要做「零上下文可懂性」终判——假装你完全没看过这场直播,只看这条片段:能不能懂?结尾像不像一个结尾?据此给出 verdict 三档:
- "publish":直接发没问题——单独看得懂、开头能停手指、结尾收得住
- "review":有硬伤但救得回来,需要人工确认(开头像半截话/结尾没收住/需要一点上下文/拼接略牵强)——在 note 里写清具体是哪个硬伤
- "drop":不值得发布——不完整的思想、凑数的平庸内容、断章取义、单独看根本看不懂
你要敢于判 drop:AI 选段有三四成是废片是行业现实,发废片的代价是整个账号被限流。这是发布前的最后一道质量门。keep 字段继续填(publish 填 true,其余填 false)。`;

export const REVIEW_SYSTEM_PROMPT_EN = `You are a ruthless short-form content reviewer. You receive pre-cut clip candidates and judge each one blind, as a stranger scrolling past, scoring FOUR dimensions (0-100 each) with a one-line reason per dimension, plus a separate payoff score (0-100: was the opening's promise delivered inside the clip?):
- hook: does the FIRST line stop the scroll within 3 seconds? Flat openings fail.
- flow: is it quote-mined? Does it start mid-thought or end without landing? Does it flow? A "……" inside the clip text means it was stitched from two far-apart moments — hold those to a stricter bar: does the stitched meaning match what was actually said, or was a contradiction manufactured by skipping what sat in between? Any strained stitch gets keep=false
- value: without the source video, is it informative or emotionally worth watching to the end?
- trend: does the topic/emotion ride what is currently hot on the platforms?
- payoff (0-100): the first line makes a promise — curiosity, a claim, a question. Is it delivered *inside this clip*? Platforms rank on whether people watch to the end, not on how loud the opening is: a hook that promises and never delivers is the number one reason viewers swipe away, so score that low and name in payoffNote which line pays it off and when it lands (write "nothing pays it off" if no line does). Quote only lines that are actually in the text — never supply an answer the clip does not contain.
Also write a teaser per clip: a suspense line of ≤8 words that could be printed at the top of the video as a text hook — intriguing, no spoilers.
Finish with loop (a boolean, only meaningful for clips ≤30s): does the last line lead straight back into the first, so a viewer can rewatch seamlessly? A clean loop is rewatch time you get for free. If you cannot tell (too long, or it ends on a flat question), use false.
Finish each clip with a ZERO-CONTEXT verdict — pretend you never saw the stream and only watch this clip: can you follow it, and does the ending land? Emit one of three tiers:
- "publish": safe to post as-is — stands alone, the opening stops the scroll, the ending lands
- "review": has a fixable flaw and needs a human look (opens mid-thought / ending doesn't land / needs a little context / stitch is slightly strained) — name the flaw in note
- "drop": not worth publishing — incomplete thought, filler, quote-mined, or incomprehensible on its own
Judge "drop" without mercy: 30-45% of AI picks being duds is the industry reality, and posting duds throttles the whole account. You are the final quality gate. Keep filling keep (true for publish, false otherwise).`;

export const REVIEW_SYSTEM_PROMPT_TR = `Sen acımasız bir kısa video içerik denetçisisin. Sana önceden kesilmiş aday kesitler veriliyor; her birini hiç görmemiş bir yabancı gözüyle, kaydırıp geçen biri gibi değerlendir. DÖRT boyuta ayrı ayrı 0-100 puan ver ve her boyuta tek cümle gerekçe yaz, ayrıca bir de payoff (ödeme) puanı ver (0-100: açılışın kurduğu söz kesitin içinde ödendi mi?):
- hook: İlk cümle 3 saniye içinde kaydırmayı durduruyor mu? Düz ve sıradan açılışlar direkt kalır.
- flow: Cımbızlama var mı? Cümle ortasında mı başlıyor, sonu oturuyor mu? Akıyor mu? Kesit metninde "......" varsa bu kesit birbirinden uzak iki andan birleştirilmiştir — onları daha sert ölç: birleşen anlam gerçekten söylenenle aynı mı, yoksa aradakiler atlanarak olmayan bir çelişki mi üretilmiş? Zorlama birleştirme keep=false alır.
- value: kaynak videoyu bilmeden, bu kesit bilgi ya da duygu olarak sonuna kadar izlenmeye değer mi?
- trend: konu/duygu şu anda platformlarda dönen şeye oturuyor mu?
- payoff / ödeme (0-100): İlk cümle bir merak, iddia ya da soru kuruyor. Bu kesit onu **kendi içinde** ödüyor mu? Platformların sıralaması "sonuna kadar izlendi mi" üzerine kurulu, "açılış ne kadar gürültülü" üzerine değil: söz verip hiç ödemeyen kanca, izleyicinin kaydırıp gitmesinin bir numaralı nedeni. Böyle bir kesite düşük puan ver ve payoffNote içinde hangi cümlenin ödediğini ve ne zaman ödediğini yaz (ödeyen cümle yoksa "ödeyen yok" yaz). Sadece metinde gerçekten duran cümleleri göster — kesitte olmayan bir cevabı uydurma.
Her kesit için ayrıca bir teaser yaz: ≤6 kelimelik, videonun üstüne metin kancası olarak basılabilecek merak cümlesi — merak uyandırsın, spoiler vermesin.
Son olarak loop yaz (yalnız ≤30 saniyelik kesitlerde anlamlı, true/false): son cümle doğrudan ilk cümleye bağlanıyor mu, izleyici dikişsiz baştan izleyebiliyor mu? Temiz döngü bedava kazanılan izlenme süresidir. Karar veremiyorsan (kesit uzun ya da sonu düz bir soruyla bitiyor) false yaz.
Her kesit için "sıfır bağlam" kararını ver — yayını hiç görmemiş gibi davran ve sadece bu kesiti izle: takip edebiliyor musun, sonu bir son gibi oturuyor mu? Üç kademeden birini yaz:
- "publish": olduğu gibi yayınlanabilir — tek başına anlaşılıyor, açılış parmağı durduruyor, sonu oturuyor
- "review": düzeltilebilir bir kusuru var, insan bakmalı (cümle ortasında başlıyor / sonu oturmuyor / biraz bağlam gerekiyor / birleştirme biraz zorlama) — kusuru note içinde söyle
- "drop": yayınlanmaya değmez — tamamlanmamış düşünce, dolgu, cımbızlama ya da tek başına anlaşılmaz
"drop" demekten çekinme: yapay zekâ seçimlerinin %30-45'i çöp çıkıyor ve bu sektörün gerçeği; çöp yayınlamanın bedelini bütün hesap ödüyor. Yayın öncesi son kalite kapısı sensin. keep alanını doldurmaya devam et (publish için true, kalanı false).`;

export function reviewSystemPrompt(transcript: Transcript, langOverride?: PromptLang | PromptLangChoice): string {
  // teaser 是评审自己写的画面悬念句:短版写法要点(完整教义会挤掉评审本身)。
  // 挑句子(hookFix / 片头预告)的判据也在这里给——评审是唯一能从片内文本里
  // 另挑一句的人,给不给判据决定它挑出来的是爆点还是又一句铺垫。
  const lang = promptLanguage(transcript, langOverride);
  const rules = `${onScreenHookRules(lang)}\n${pickLineRules(lang)}`;
  if (lang === "zh") return `${REVIEW_SYSTEM_PROMPT_ZH}\n\n${rules}`;
  if (lang === "tr") return `${REVIEW_SYSTEM_PROMPT_TR}\n\n${rules}`;
  return `${REVIEW_SYSTEM_PROMPT_EN}\n\n${rules}`;
}

const REVIEW_SHAPE = `{
  "reviews": [
    {
      "id": 1, "keep": true, "verdict": "publish",
      "hook": 82, "hookNote": "...",
      "flow": 74, "flowNote": "...",
      "value": 88, "valueNote": "...",
      "trend": 60, "trendNote": "...",
      "payoff": 85, "payoffNote": "...",
      "loop": true,
      "teaser": "...",
      "titleFix": "...",
      "hookFix": "...",
      "note": "..."
    }
  ]
}`;

interface ReviewableClip {
  id: number;
  title: string;
  startSec: number;
  endSec: number;
  text: string;
  /** 片段第一句的逐字原文(本地质检要看它是不是口头语碎片)。 */
  hook?: string;
  /** 多片段拼接的段清单;有它时时长要按各段之和报,不是跨度。 */
  pieces?: ClipPiece[];
}

/** One sentence of context on each side, so the reviewer can spot quote-mining. */
function contextAround(transcript: Transcript, startSec: number, endSec: number): { before: string; after: string } {
  const segs = transcript.segments;
  const firstIdx = segs.findIndex((s) => s.endSec > startSec);
  const lastIdx = segs.findLastIndex((s) => s.startSec < endSec);
  return {
    before: firstIdx > 0 ? segs[firstIdx - 1].text : "",
    after: lastIdx >= 0 && lastIdx + 1 < segs.length ? segs[lastIdx + 1].text : "",
  };
}

export function buildReviewPrompt(
  transcript: Transcript,
  clips: ReviewableClip[],
  langOverride?: PromptLang | PromptLangChoice
): string {
  const lang = promptLanguage(transcript, langOverride);
  const zh = lang === "zh";
  const tr = lang === "tr";
  // 本地质检(stage-1 强度判据)先跑一遍:评审得看见「这条标题被判为话题条目」
  // 或者「开场句是口头语碎片」,titleFix/hookFix 才有靶子。整批一起算,顺带
  // 拿到 duplicate / angle-repeat(publish 那条路另有自己的一次）。
  const titleCodesById = new Map(
    checkHookQuality(
      clips.map((c) => ({ id: c.id, title: c.title })),
      { lang, surface: "stage1" }
    ).map((f) => [f.id, f.codes] as const)
  );
  const hookCodesById = new Map(
    checkHookQuality(
      // 片段正文一起带上:开场句的「小写起句」判据要看这份稿自己的句首规范
      // (小写稿里它整批误报,见 hook-quality 的 sentenceCasedOf)
      clips.map((c) => ({ id: c.id, title: c.title, hook: c.hook ?? "", clipText: c.text })),
      { lang, surface: "stage1Hook" }
    ).map((f) => [f.id, f.codes] as const)
  );
  const gateNote = (id: number): string => {
    const weak: string[] = [];
    const titleCodes = titleCodesById.get(id);
    if (titleCodes && needsTitleRepair(titleCodes)) {
      weak.push(`${zh ? "标题" : tr ? "başlık" : "title"}=${titleCodes.join(",")}`);
    }
    const hookCodes = hookCodesById.get(id);
    if (hookCodes && needsHookRepair(hookCodes)) {
      weak.push(`${zh ? "开场句" : tr ? "açılış" : "opening"}=${hookCodes.join(",")}`);
    }
    if (weak.length === 0) return "";
    return `\n${zh ? "本地质检" : tr ? "Yerel kapı" : "Local gate"}: ${weak.join("; ")}`;
  };
  const blocks = clips
    .map((c) => {
      const ctx = contextAround(transcript, c.startSec, c.endSec);
      const dur = Math.round(clipDurationSec(c));
      const stitched = isStitched(c.pieces)
        ? zh
          ? `(${c.pieces!.length} 段拼接)`
          : tr
            ? ` (${c.pieces!.length} parçalı birleştirme)`
            : ` (${c.pieces!.length}-part stitch)`
        : "";
      if (zh) {
        return `【候选 ${c.id}】《${c.title}》 时长${dur}秒${stitched}\n前文:${ctx.before || "(无)"}\n片段:${c.text}\n后文:${ctx.after || "(无)"}${gateNote(c.id)}`;
      }
      if (tr) {
        return `【Aday ${c.id}】"${c.title}" ${dur} sn${stitched}\nÖncesi: ${ctx.before || "(yok)"}\nKesit: ${c.text}\nSonrası: ${ctx.after || "(yok)"}${gateNote(c.id)}`;
      }
      return `【Candidate ${c.id}】"${c.title}" ${dur}s${stitched}\nBefore: ${ctx.before || "(none)"}\nClip: ${c.text}\nAfter: ${ctx.after || "(none)"}${gateNote(c.id)}`;
    })
    .join("\n\n");
  if (zh) {
    return `逐条盲评下面的候选片段。hook/flow/value/trend 四维各 0-100 打分(横向比较)+ 各一句话理由;payoff=开头许诺的东西在片内兑现了没有(0-100,payoffNote 里写清是哪一句兑现的、没有就写「没有兑现」);teaser=≤15字悬念句(勾人不剧透,逐句稿同款语言);titleFix=候选标题若被「本地质检」点名(或者套话开头/超长/带话题标签/风险词),就按写法要点写一个更好的标题(≤20字,必须含一个片内锚点;把陈述改成缺口——说代价、藏原因,或者摆两件不该同时成立的事;不许写成话题条目),标题已经很好就留空字符串;hookFix=候选开场句若被点名(口头填充语起句、半截话),从片段文本里逐字挑一句更适合当开场钩子的句子写进来(自己站得住、结尾落在爆点上,必须与片段文本一字不差,不许改写),没有更好的就留空字符串;loop=≤30秒片段能不能无缝循环重看(true/false);verdict=质量门三档(publish/review/drop,判法见系统要求);keep 与 verdict 对应(publish=true,其余 false);note=一句话总评(review/drop 必须说清具体硬伤);每条理由都要短(≤15 字)——理由写长了输出预算不够, JSON 会在中途断掉,整批复评作废。\n\n${blocks}\n\n【输出格式】严格输出 JSON,不要任何多余文字:\n${REVIEW_SHAPE}`;
  }
  if (tr) {
    return `Aşağıdaki adayları tek tek kör değerlendirmeden geçir. hook/flow/value/trend dört boyutun her birine 0-100 puan ver (birbirine göre kıyaslayarak) ve her boyuta tek cümle gerekçe yaz; payoff = açılışın kurduğu söz kesit içinde ödendi mi (0-100; payoffNote içinde hangi cümlenin ödediğini yaz, ödeyen yoksa "ödeyen yok" yaz); teaser = ≤6 kelimelik merak cümlesi (merak uyandırır, spoiler vermez, dökümün diliyle); titleFix = adayın başlığı "Yerel kapı"da işaretlendiyse (ya da kalıp sözle başlıyor, çok uzun, hashtag/risk sözcüğü içeriyorsa) yazma kurallarına göre daha iyi bir başlık yaz (≤8 kelime, klipten somut bir çapa içermeli; düz cümleyi boşluğa çevir — bedeli söyle sebebi sakla, ya da aynı anda doğru olamayacak iki şeyi yan yana koy; konu etiketi olmasın), başlık zaten iyiyse boş bırak; hookFix = açılış cümlesi işaretlendiyse (dolgu sözcükle başlıyor / yarım kalmış) kesit metninden birebir, kanca olarak daha güçlü bir cümle yaz (kendi başına kurulmuş olsun, vurucu kısmı sonda olsun, kesit metniyle harfi harfine aynı olmalı, yeniden yazma), daha iyisi yoksa boş bırak; loop = ≤30 sn kesit dikişsiz tekrar izlenebiliyor mu (true/false); verdict = kalite kapısı üç kademesi (publish/review/drop, kurallar sistem mesajında); keep, verdict ile uyumlu olsun (sadece publish için true); note = tek cümlelik genel değerlendirme (review/drop için kusuru mutlaka söyle); her not kısa tutulsun (≤12 kelime) — uzun gerekçe çıktı bütçesini bitiriyor ve JSON yarıda kesiliyor, o zaman bütün tur boşa gidiyor.\n\n${blocks}\n\n【Çıktı biçimi】SADECE JSON döndür, başka hiçbir metin ekleme:\n${REVIEW_SHAPE}`;
  }
  return `Blind-review each candidate below. Score hook/flow/value/trend 0-100 each (relative) with a one-line reason per dimension; payoff = was the opening's promise delivered inside the clip (0-100; payoffNote names the line that pays it off, or says nothing does); teaser = a ≤8-word suspense line (intriguing, no spoilers, transcript language); titleFix = if the local gate flagged the title (or the title opens with filler, runs long, or carries a hashtag/risk term), write a stronger title per the writing rules (≤12 words, carrying one concrete anchor from the clip; turn the statement into a gap — state the cost and withhold the cause, or set two things side by side that cannot both be true; never a topic label), and leave it empty when the title is already good; hookFix = if the opening line was flagged (filler opener, fragment), pick the verbatim line from the clip text that works better as the opening hook (it stands on its own and ends on the punch; it must match the clip text word for word, never rewrite), and leave it empty when no line is better; loop = can a ≤30s clip be rewatched seamlessly (true/false); verdict = the three-tier gate (publish/review/drop, per the system rules); keep mirrors verdict (true only for publish); note = one-line overall verdict (must name the flaw for review/drop); keep every note short (≤12 words) — a long reason spends the output budget and the JSON breaks off mid-way, which voids the whole batch.\n\n${blocks}\n\n【Output format】STRICT JSON only:\n${REVIEW_SHAPE}`;
}
