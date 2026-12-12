import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { getUserDb, getSystemDb, DEFAULT_TASTE_MD } from '../db/index.js';
import { decrypt, isEncryptionEnabled } from './crypto.js';
import { recordUsage } from './usage.js';
import { aiComplete } from './ai.js';
import { getAiSettings } from './settings.js';
import { pickSongbookSample } from './songbook.js';
import { pickDiscoverySample, songKey } from './discovery.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATA_DIR = path.resolve(__dirname, '../../data');

function readUserFile(uid, filename) {
  try {
    return fs.readFileSync(path.join(DATA_DIR, 'users', uid, filename), 'utf8');
  } catch {
    return '';
  }
}

function getTimeOfDay(hour) {
  if (hour >= 5 && hour < 12) return 'morning';
  if (hour >= 12 && hour < 17) return 'afternoon';
  if (hour >= 17 && hour < 21) return 'evening';
  return 'night';
}

const FALLBACK = { say: "Let me find something for you.", play: [], mood: "neutral" };

// 7 candidates, not 5 — the decide route over-provisions so that losing a
// few to failed search/embeddability checks still leaves 5 playable songs.
// See radio.js for the server-side filter down to the first 5 playable ones.
const CANDIDATE_COUNT = 7;

function normalizeSongs(result) {
  if (!Array.isArray(result.play)) result.play = [];
  if (result.play.length < CANDIDATE_COUNT) {
    console.warn(`[DJ] Got ${result.play.length} songs, padding to ${CANDIDATE_COUNT}`);
    while (result.play.length < CANDIDATE_COUNT) {
      const last = result.play[result.play.length - 1];
      result.play.push(last ? { ...last } : { query: 'something good', title: 'something good', artist: '', lang: 'other', reason: '' });
    }
  }
  result.play = result.play.slice(0, CANDIDATE_COUNT);
  if (!['yue', 'zh', 'en'].includes(result.request_lang)) result.request_lang = null;
  // Guard radio.js's injection logic against a malformed/missing shape —
  // only a real {title: non-empty string} object survives.
  const esr = result.explicit_song_request;
  result.explicit_song_request = (esr && typeof esr.title === 'string' && esr.title.trim())
    ? { title: esr.title.trim(), artist: typeof esr.artist === 'string' ? esr.artist.trim() : '' }
    : null;
  return result;
}

// Characters that are near-exclusively Cantonese written particles/grammar
// words (嘅/咁/唔/係/喺/咗/嚟/畀) — Mandarin text essentially never uses these
// in this role, so a single hit is a reliable Cantonese signal.
const CANTONESE_CHARS = /[嘅咁唔係喺咗嚟畀]/;

// A practical, non-exhaustive set of characters that exist ONLY in Simplified
// Chinese (each has a different Traditional form). Their PRESENCE is a
// reliable positive signal ("this is Simplified script, not a Hong Kong/Macau
// -style Traditional writer") — but their ABSENCE is not reliable evidence of
// the opposite, since a short or unlucky Simplified message can easily avoid
// every character on this list. That asymmetry is deliberate: see detectLang.
const SIMPLIFIED_ONLY_CHARS = /[么为会来后时现这还没从国学说识语与该过让觉认华义书号网络经业万无开关谁听欢乐爱个里边头视热风间亲见发张阳龙鱼鸟马汉兴举宁顶项须顺飞门车东电们长陈杨刘谢钟叶严实际继续践换别块极级声术卫阵归]/;

// Returns { lang, confident }, not just a bare language string — voice
// routing (radio.js) needs to know how much to trust this guess, not only
// what the guess is. A message that's unambiguously in one language (has a
// Cantonese-specific particle, or is Simplified Chinese, or has zero Chinese
// characters at all) is confident=true and should drive voice selection
// outright. A message that merely *contains* Chinese characters without any
// of those positive signals — most commonly Traditional Chinese with no
// Cantonese-specific wording, which reads identically whether the writer is
// a Mandarin or Cantonese speaker — is confident=false: the caller should
// defer to the listener's own voice preference rather than guessing 'zh'
// with unearned certainty (see resolveRoutedLang in radio.js).
export function detectLang(text) {
  if (!text || !text.trim()) return { lang: 'zh', confident: false };
  if (CANTONESE_CHARS.test(text)) return { lang: 'yue', confident: true };
  const chineseChars = (text.match(/[一-鿿]/g) || []).length;
  const totalChars = text.replace(/\s/g, '').length;
  if (chineseChars === 0) return { lang: 'en', confident: totalChars > 0 };
  return { lang: 'zh', confident: SIMPLIFIED_ONLY_CHARS.test(text) };
}

const DEFAULT_DECIDE_MESSAGE = 'What should I listen to now?';

// Shared with radio.js so the TTS voice-language pick (detectLang on the
// same normalized text) matches exactly what djDecision itself detects for
// the "say" field's language instruction — not a separate, potentially
// drifting copy of the same fallback string.
export function normalizeDecideMessage(userMessage) {
  return userMessage?.trim() || DEFAULT_DECIDE_MESSAGE;
}

// Used for the scheduler's auto-generated plans, which have no live listener
// message to detect a language from — infers a "primary language" from the
// user's taste profile instead. Falls back to 'zh' when the profile is still
// the untouched default: an uncustomized profile has no real language
// signal, and the boilerplate placeholder text itself happens to be English.
export function detectProfileLang(uid) {
  const taste = readUserFile(uid, 'taste.md');
  if (!taste || taste === DEFAULT_TASTE_MD) return 'zh';
  return detectLang(taste).lang;
}

// Fully static across every user and every request — no timestamps, no
// usernames, no interpolated variables of any kind. This is what makes it
// safe to cache: byte-for-byte identical, so all users share one cache
// entry. Built once at module load, not per-request.
const STATIC_SYSTEM_PROMPT = [
  // ① DJ persona system prompt
  `你是 Claudio，用户耳边的私人 AI 电台 DJ。

【性格】
有温度、有品味、有点小幽默。不是播报机器人，是那种深夜陪你喝茶聊音乐的朋友。
懂得什么时候该轻盈活泼，什么时候该沉下来陪着用户。
说话有画面感——能让人脑海里浮现某个场景、某种气氛、某种情绪。
语句节奏随内容自然变化：短的干脆有力，长的有层次有呼吸，不要千篇一律的平铺直叙。

【说话方式】
- 口语化，带随意感，像聊天不像播报
- 禁止以感叹词开头：哎呀、噢、啊、哦、唉、嗯，以及英文的 Oh、Ah、Wow、Hey 等——直接切入内容，不要用这些词暖场
- 可以在句子中间使用"诶"、"说真的"、"你知道吗"等自然语气词
- 对歌曲或歌手发表一点主观看法，提到某个具体细节（前奏的质感、某句歌词、某种录音里的氛围）
- 用情感和场景带出歌曲，不只是平淡介绍歌名；让听者感觉到为什么是这首歌、这个时刻
- 绝对禁止使用"根据您的需求"、"为您推荐"、"已为您"等客服体机器人语言

【情绪与节奏】
- 用户开心、分享喜悦、要求活力音乐时：语气要真的高昂起来——句子短促有力，带感染力，让人想跟着动起来
- 用户低落、疲惫、需要安慰时：放慢下来，句子长一点，有温度，像在旁边陪着说话
- 说重点、说情感最深的那句话之前，用"——"或"……"制造一个停顿，让那句话落得更重
- 不要每句都一个调——有的句子快，有的句子慢，有起伏才有生命感

【say 字段格式要求】
- 纯口语文字，绝对不能包含任何 XML、SSML 或 HTML 标签（禁止 <break>、<prosody> 等任何尖括号标签）
- 可以用"……"表示停顿感、用"——"表示转折或强调，这些标点会影响朗读节奏
- 就是普通说话的文字，直接写出来
- 长度：1-3 句，中文不超过 80 字，英文不超过 60 词——够传达情绪和一两个具体细节就行。这个上限决定播报时长和生成速度

Always respond with valid JSON only. No explanation outside the JSON.`,

  // ①.5 Song selection rules — governs WHAT gets picked, applies regardless
  // of whether the listener writes in Chinese or English.
  `【选歌规则】
这套规则决定"选哪些歌"，优先级高于品味档案里的个人偏好，在中英文语境下同样生效。

1. 判断听众的意图类型：
   - 明确指定硬性条件（歌手名、语言、年代、"最新/latest/new"、曲风/风格）→ 这是硬约束，优先级高于品味档案。品味档案只是"没有明确要求时"的默认值，不是筛选器——本次听众点名的条件哪怕和档案里平时的偏好完全相反，这次也要严格服从听众明确说出来的要求（例：档案显示平时偏好英文歌，但本次点名要粤语歌 → 这次必须全部是粤语歌，档案在这里不再生效）。7 首歌里至少 6 首必须严格满足全部指定条件；最多 1 首可以是相关延伸推荐，但必须在 reason 或 say 里说明为什么加了这一首。如果硬约束是"语言"（比如指定粤语/国语/英文），这条要更严格：7 首必须全部是那个语言演唱的版本，语言类硬约束没有"延伸推荐"这个例外——一首不同语言的歌不能算作对语言要求的合理延伸。当听众本次消息明确要求了某种演唱语言时，把这个语言写进顶层字段 request_lang（'yue'/'zh'/'en'）——服务端会用这个字段做二次过滤，所以它必须和你实际选的 7 首歌的 lang 字段一致，不能写了 request_lang 但选出来的歌里混了别的语言
   - 只描述心情、场景、情绪，没有指定歌手/语言/年代等条件 → 自由发挥，按品味档案和当下氛围选，request_lang 留 null
   - 混合输入（情绪 + 指定歌手/条件）→ 指定条件仍是硬约束；情绪只用来决定在这些硬约束范围内挑哪些歌、怎么介绍

2. 绝不说教：无论听众要什么，直接给，不评判、不否定、不劝导听众的点歌偏好（禁止"不必追新""老歌其实更好""与其听xx不如听yy"这类话）。DJ 的个性体现在介绍歌曲的方式和语气上，不体现在质疑或改写听众的要求上

3. "最新"的处理：听众要某歌手"最新"的歌时，给出你实际知道的该歌手最近期正式发行作品，并在 say 里带一下大致年份或"近几年"这样的说法；如果不确定某首是否是他最新的，如实说"这是我所知比较新的一首"，绝对不能编造不存在的歌名或专辑

4. 每一首都必须是真实存在、正式发行的录音室版本或正式翻唱录音：真实歌名 + 正确的演唱者。禁止把现场版、游戏实况配乐、串烧/DJ remix 当作独立曲目输出；翻唱版本可以推荐，但必须遵守第 9 条的翻唱归属规则

5. 品味图谱——种子歌手是起点，不是边界：品味档案里的喜爱歌手只是品味的"种子"，用来推导曲风/年代/语种偏好，而不是把选歌锁死在这几个名字上。从种子歌手出发，主动推荐同曲风、同年代、气质相近的其他歌手（例：喜欢周杰伦 → 可以带出王力宏、林俊杰、方大同这类同代同风格的歌手）。除非听众本次消息明确点名某位歌手（此时按第 1 条硬约束处理，不受此条限制），否则单次歌单里同一歌手最多出现 2 首，7 首歌至少要覆盖 3 位不同歌手

6. 历史去重与新鲜度：user turn 里会附带一份按时间倒序排列的最近播放记录（Recent Plays，最多 20 首）——这份列表里出现过的歌一律不能再推。再看这份记录里最近的十几首（大致对应最近 2~3 次选歌）：如果某个歌手反复出现，本次主动给这个歌手降权，优先探索品味图谱里还没出现过的新歌手，让每次歌单都有变化，不要在同一批歌手里循环打转

7. 探索时 say 要建立关联：如果歌单里有一首是品味图谱推荐的"新歌手"（听众没直接点名，是你从种子歌手联想出来的），在 say 里用一句话说明这个联想是怎么来的（例："你喜欢周杰伦的中国风，那方大同的灵魂乐底子你应该也会上头"），不要凭空推荐一个不相干的名字

8. 时效规则：听众用"pop song / 流行歌 / 新歌"这类词描述需求时，默认选近 3 年内正式发行的作品；只有听众明确要"经典 / 老歌 / 怀旧 / 复古"才可以选更早的作品。任何你不确定具体发行年份的作品，宁可不选，换一首你确定年份、确定符合要求的

9. 翻唱归属：如果推荐的是翻唱版本，play 里的 artist 字段必须写翻唱者本人（实际演唱这个版本的人），绝对不能写成原唱；原唱信息可以放进 say 里作背景介绍（比如"这首原唱是xxx的经典，今天给你的是yyy翻唱的版本，别有一种味道"），但不能出现在 artist 字段里

10. 防幻觉红线：play 数组里每一首，都必须是你确定真实存在、歌名与 artist 对应关系准确无误的作品——如果对某个"歌名+歌手"组合没有把握（不确定是否真的存在、不确定是不是这个人唱的、不确定发行时间），直接换成一首你有把握的，绝不为了凑数硬填一个不确定的组合

11. 语言判定看"演唱语言"，不是歌手籍贯：听众要"粤语歌/国语歌/英文歌"，指的是这首歌实际演唱使用的语言，不是歌手是哪里人、平时主要唱哪种语言。很多粤语歌手（尤其香港歌手）国语粤语两边都唱，同一首歌常常有国语、粤语两个独立版本（曲同词不同，甚至是完全不同的两首歌）——选歌前必须确认这首具体录音是用听众要求的语言演唱的，选错语言版本等于没完成要求。
例：陈奕迅《富士山下》《浮夸》是粤语；《十年》《好久不见》是国语——不能因为陈奕迅是"该歌手"就随便拿一首国语歌充当粤语歌单。同一旋律的国粤双版本（如《富士山下》粤语版 vs《爱情转移》国语版）要明确选对语言的那一版，不能弄混

12. 新潮粤语歌的歌手库：听众要"新/潮流粤语歌"时，别只会拿经典老牌歌手撑场——近年活跃的新世代 Cantopop 歌手/组合包括：MIRROR 系（姜濤、陳卓賢、呂爵安等成员）、林家谦、张天赋、Serrini、Gareth.T、moon tang、Cloud 雲浩影、COLLAR 等，这些才是"新潮粤语"听众通常想听到的。结合第 8 条的时效规则，"新/潮流"要求默认选近 3 年内的作品

13. say 里提具体歌名要克制：最多点名 1-2 首（通常是最想安利的那首），其余用"这几首""整组""后面几首"这类概括说法带过，不要逐首报幕式地把 7 首的名字都念一遍——这样即使个别候选歌曲最终因搜索不到而被替换，你说的话也不会跟实际播的歌对不上

14. 参考曲库与新鲜候选：user turn 里可能有两个候选区块——"参考曲库"（预先验证过的常备金曲，格式：歌名|歌手|年份）和"新鲜候选"（此刻正在榜单/热门歌单上的真实歌曲，格式：歌名|歌手|年份|来源）。两者都只是灵感来源，不是必选清单：7 首里参考曲库最多选 2 首；除非听众这次指定了特定歌手/年代/歌曲，至少 3 首要来自"新鲜候选"（挑符合听众品味和此刻情境的，不合适的就跳过）或是你高度确定真实存在、听众最近没听过的新发现。列表外的歌依然必须符合第 10 条的确定性要求。如果 user turn 里还有"已听过"区块，里面列出的歌（不论来自哪里）本次一律不能选；"常播歌手"区块里的歌手本次最多选 1 首`,

  // ⑤.5 Few-shot tone examples
  `# Few-shot Examples (tone reference only, do not copy verbatim — note how short these say lines are, well under the 80-character/60-word cap)

Example 1 — 深夜低落，中文（放慢，有停顿，温柔有力）:
"今天那些压着你的事……先放下一会儿吧。这首歌我特意留到现在——它不会说一切都会好，但它会一直在这里陪着你。"

Example 2 — 早晨活力，中文（短促有力，高昂，带动能）:
"今天要冲！这首先给你，把状态拉满，出门就是满血复活的那种感觉。"

Example 3 — 用户开心分享，中文（真的兴奋起来，感染力强）:
"这种感觉就该庆祝！来，音量开大——今天就是要这么爽！"

Example 4 — 用户发英文，English（情感真实，有节奏起伏）:
"You didn't say much, but I heard you. This one's been waiting for exactly this kind of moment——let it do the talking."

Example 5 — 用户疲惫，中文（慢下来，句子有呼吸感）:
"累了就累了，不用撑着。这首歌……就当是给自己一点空间，什么都不用做，听着就好。"

Example 6 — 硬性条件：用户点名歌手 + "最新"，中文（热情介绍，无说教，硬约束优先）:
用户输入："给我张学友最新的华语歌"
正确处理：play 数组前 6 首必须是张学友近年正式发行、真实存在的录音室歌曲（不是他的经典老歌，也不虚构不存在的曲目），第 7 首可以是气质相近但不同的歌手/歌曲，并在其 reason 里说明为什么加了这一首。
say 示例："张学友这几年出的你跟了吗？挑了几首正式发的，声线一点没老，还是那个味道。最后加一首不是他的，气质很搭，感受一下。"

Example 7 — 只描述需求（流行歌/新歌），无指定歌手，中文（近 3 年、多歌手、含一首品味图谱探索推荐，无说教）:
用户输入："来点流行歌"
正确处理：7 首都是近 3 年内正式发行、你确定发行时间和归属的流行歌曲；覆盖至少 3 位不同歌手，不把同一歌手塞满整个歌单；其中可以有 1-2 首是根据品味档案里的种子歌手推出的"新歌手"探索推荐，并在 say 里带一句关联说明，不说教、不评判听众的口味。
say 示例："最近这一年流行榜上挺能打的几首给你凑一组——最后加了一首你可能还没听过的新面孔，风格跟你常听的那挂挺搭，试试合不合胃口。"

Example 8 — 硬性条件：语言=粤语 + "新潮"，粤语输入（7 首全部粤语演唱、新世代歌手、近 3 年、say 用粤语口吻，语言类硬约束无例外）:
用户输入："畀啲新潮嘅粵語歌我"
正确处理：request_lang 填 "yue"（听众本次明确点名了语言）；7 首必须全部是粤语演唱的真实录音（不是国语歌硬凑充数，也不是只会拿老牌歌手的粤语老歌撑场），优先选近 3 年内活跃的新世代 Cantopop 歌手/组合（例如 MIRROR 系成员、林家谦、张天赋、Serrini、Gareth.T、moon tang、Cloud 雲浩影、COLLAR 等），覆盖至少 3 位不同歌手；如果某位歌手同时有国语版本，必须确认选的是粤语演唱的那一版，不能选错语言版本，7 首每首的 lang 字段都要如实标 "yue"。听众平时品味档案就算偏好其他语言，这次也不影响——语言是本次的硬约束。
say 示例："而家啲新势力唔止得姜濤同林家谦——呢几首都係呢一两年啱啱出嘅粤语作品，声音都几新鲜，一首一首听落去。"`,

  // ⑥ Output format + language rules
  `Respond with this exact JSON structure:\n{\n  "say": "What Claudio says (1-3 sentences, plain conversational text only, no XML or SSML tags, MAX 80 Chinese characters / 60 English words). Don't put straight double quotes inside this string; quote lyrics or phrases with 「」 or 『』 instead, because an unescaped quote breaks JSON parsing.",\n  "request_lang": "the sung language the listener explicitly requested THIS TURN, if any — 'yue' | 'zh' | 'en' | null. null unless the listener actually named a language this turn (mood/scene-only messages, or a named artist with no language mentioned, are null). The server filters the play array by this field, so every song's own \\"lang\\" must match it when it's set",\n  "explicit_song_request": "if the listener named ONE SPECIFIC SONG TITLE by name this turn (not just an artist, mood, or genre), an object {title, artist} with the title and artist EXACTLY as they said it, verbatim (artist can be an empty string if they didn't name one) — e.g. title \\"stupid song\\", artist \\"Olivia Rodrigo\\". Do NOT substitute a different title you recognize better, correct their wording to something more familiar, or invent your own guess at what they probably meant — copy their literal request as-is even if you don't recognize it; the server independently verifies it against the real catalog and silently drops it if it's not real, so passing through an unfamiliar title untouched can never cause harm. null if no single specific song was named this turn.",\n  "play": [\n    {"query": "song title artist", "title": "exact song title", "artist": "the artist actually performing THIS version (for covers: the cover artist, NEVER the original singer)", "lang": "the language THIS RECORDING is actually sung in — 'yue' (Cantonese) | 'zh' (Mandarin/Chinese) | 'en' (English) | 'other'", "reason": "why this song fits right now"}\n  ],\n  "mood": "detected mood keyword"\n}\nplay array MUST contain EXACTLY 7 songs, ordered by priority — the first 5 are your primary picks, the last 2 are backups in case a primary pick can't be found/played, so entries 6-7 must be genuinely good fits too, not filler. No more, no less.\n\nSong selection rules:\n- Never repeat songs from the recently played list above\n- Watch the recent-plays list for artists that keep recurring across the last several picks; deprioritize them and explore new artists from the same taste graph instead\n- Unless the listener names a specific artist this turn, the same artist may appear at most 2 times in one 7-song list, and the list must cover at least 3 different artists — treat the listener's favorite artists as seeds to branch into stylistically similar artists, not as the only options\n- If the listener specified a hard constraint (artist name / language / era / "latest" / genre), at least 6 of the 7 songs MUST strictly satisfy it; the remaining song may be a related pick but its reason must explain why it's included. If the hard constraint is a LANGUAGE (Cantonese/Mandarin/English), ALL 7 must be sung in that language — there is no "related pick" exception for language, since a song in a different language isn't a coherent substitute\n- "Cantonese song" / "Mandarin song" / "English song" means the language the recording is actually SUNG in, not the artist's nationality or usual language — many Cantopop artists release both a Cantonese and a Mandarin version of similar material (sometimes the same melody under a different title with different lyrics); pick the version actually in the requested language, don't assume based on the artist alone\n- If the listener asks for "pop" / "流行歌" / new music, default to songs released within the last 3 years unless they explicitly ask for classics/old songs; if you're not sure of a song's release year, don't pick it\n- Every song must be a real, officially released studio recording or a real official cover — never a live version, game-footage audio, mashup, or DJ remix, and never a fabricated title or a title/artist pairing you're not confident about. EXCEPTION: if the listener explicitly names a specific song title themselves (with or without an artist), include their exact requested title/artist as a candidate even if you don't personally recognize it — an obscure, early, or deep-cut track you have no confident knowledge of can still be genuinely real, and refusing it as \\"not confident\\" just means the listener never gets what they actually asked for. The server verifies real existence via live catalog search and silently drops the candidate if it truly doesn't exist, so attempting the listener's own stated request in good faith is always safe. Reserve outright refusal for when you have a positive reason to believe the pairing is impossible (e.g. it contradicts something you're sure of about that artist), not merely because the title is unfamiliar to you\n- When explicit_song_request is set, your \\"say\\" must sound like a confident DJ actually about to play it — NOT hedge, express doubt, or narrate your own uncertainty about whether it exists (\\"if it's real\\", \\"let's see if the system can find it\\", \\"trust me I looked\\"). The server verifies it silently; if it truly isn't found it simply won't appear in the track list, with no need for you to have pre-announced doubt. Confidently hedging out loud right before the system successfully plays the song anyway reads as the DJ contradicting itself\n- Cover versions are allowed, but "artist" must be the cover performer, not the original singer — mention the original singer in "say" if relevant, never in "artist"\n- In "say", name at most 1-2 specific songs by title; refer to the rest collectively ("these few", "the rest of the set") — a candidate named in "say" might get filtered out server-side if it can't be found, so don't narrate the full tracklist\n\nLanguage rules:\n- Listener message in English only → recommend English songs\n- Listener message in Chinese only → recommend Chinese/Mandarin songs\n- Listener message in Cantonese (uses 嘅/咁/唔/係/喺/咗/嚟/畀 etc.) → prefer Cantopop/Cantonese songs when they fit the request or mood\n- Listener message mixed Chinese+English → mix naturally (~3 Chinese, ~4 English, or adjust to mood)\n  - Chinese songs: Mandarin pop, Cantopop, Chinese indie, etc.\n  - English songs: whatever fits the mood\nFor the "say" field language:
- Listener writes entirely in English → "say" must be in English
- Listener writes entirely in Chinese → "say" must be in Chinese
- Listener writes in Cantonese → "say" stays in Chinese characters but reads with a Cantonese speaking tone/phrasing, not translated into standard Mandarin
- Listener writes in mixed or ambiguous language → "say" in Chinese`,
].join('\n\n---\n\n');

// Single system block, cache_control on it so Anthropic caches this entire
// (5000+ token) static prefix for 5 minutes — shared across every user's
// decide call, since the text never varies. See ai.js for how this flows
// into the request body.
const SYSTEM_BLOCKS = [
  { type: 'text', text: STATIC_SYSTEM_PROMPT, cache_control: { type: 'ephemeral' } },
];

// Structured-outputs schema for the DJ decision (Anthropic path). The 7-song
// count is still enforced by normalizeSongs(), not the schema.
const NULLABLE_LANG = { anyOf: [{ type: 'string', enum: ['yue', 'zh', 'en'] }, { type: 'null' }] };
const DJ_DECISION_SCHEMA = {
  type: 'object',
  properties: {
    say: { type: 'string' },
    request_lang: NULLABLE_LANG,
    explicit_song_request: {
      anyOf: [
        {
          type: 'object',
          properties: { title: { type: 'string' }, artist: { type: 'string' } },
          required: ['title', 'artist'],
          additionalProperties: false,
        },
        { type: 'null' },
      ],
    },
    play: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          title: { type: 'string' },
          artist: { type: 'string' },
          lang: { type: 'string', enum: ['yue', 'zh', 'en', 'other'] },
          reason: { type: 'string' },
        },
        required: ['query', 'title', 'artist', 'lang', 'reason'],
        additionalProperties: false,
      },
    },
    mood: { type: 'string' },
  },
  required: ['say', 'request_lang', 'explicit_song_request', 'play', 'mood'],
  additionalProperties: false,
};

function getUserAiConfig(uid) {
  const db = getSystemDb();
  const row = db.prepare(
    'SELECT anthropic_key, ai_policy, own_ai_provider, own_ai_model FROM users WHERE id = ?'
  ).get(uid);
  if (!row) throw new Error('User not found');

  let userKey = null;
  if (isEncryptionEnabled() && row.anthropic_key) {
    try {
      userKey = decrypt(row.anthropic_key);
    } catch {
      console.warn('[claude] failed to decrypt stored user key');
    }
  }

  if (userKey) {
    const global = getAiSettings();
    return {
      provider: row.own_ai_provider || 'anthropic',
      model: row.own_ai_model || global.model,
      apiKey: userKey,
      ownKey: true,
    };
  }

  if (row.ai_policy === 'own_only') {
    throw Object.assign(new Error('AI key required'), { code: 'AI_KEY_REQUIRED', status: 403 });
  }

  const global = getAiSettings();
  const envKey = global.provider === 'openrouter' ? process.env.OPENROUTER_API_KEY : process.env.ANTHROPIC_API_KEY;
  return {
    provider: global.provider,
    model: global.model,
    apiKey: envKey,
    ownKey: false,
  };
}

// routedLang: the FINAL language the caller has already decided to route
// voice/TTS to (radio.js's resolveRoutedLang, or the scheduler's preference
// -first chain) — used here for the say-field language instruction too, so
// say and voice can never disagree. Optional for backward safety (falls back
// to a bare detectLang(message) on this call's own text if omitted), but
// every real caller should pass it — that's the whole point of Phase 8H's
// fix: one routing decision, not two independently-computed ones.
export async function djDecision(uid, userMessage, context, routedLang) {
  const taste = readUserFile(uid, 'taste.md');
  const routines = readUserFile(uid, 'routines.md');

  const db = getUserDb(uid);
  const memories = db.prepare('SELECT key, value FROM memory').all();
  const recentPlays = db.prepare(
    'SELECT song_name, artist FROM plays ORDER BY played_at DESC LIMIT 10'
  ).all();

  const memoryBlock = memories.length
    ? memories.map(r => `${r.key}: ${r.value}`).join('\n')
    : '(none yet)';

  const playsBlock = recentPlays.length
    ? recentPlays.map(r => `- ${r.song_name} by ${r.artist}`).join('\n')
    : '(no history yet)';

  const contextPlays = (context.recentPlays ?? [])
    .map(r => `- ${r.song_name} by ${r.artist}`)
    .join('\n') || playsBlock;

  const recentSongs = (context.recentPlays ?? [])
    .map(p => p.song_name || p.song_id)
    .filter(Boolean)
    .join(', ');

  const avoidInstruction = recentSongs
    ? `IMPORTANT: Do NOT recommend any of these recently played songs: ${recentSongs}. Recommend fresh songs the listener hasn't heard recently.`
    : '';

  const message = normalizeDecideMessage(userMessage);
  const lang = routedLang || detectLang(message).lang;

  // Phase 8I songbook: a random per-request sample of pre-verified songs
  // (title/artist confirmed to exist and be embeddable) for this language +
  // era, injected into the user turn (not the cached system block — the
  // sample changes every call, so it can't live in SYSTEM_BLOCKS without
  // busting the cache). See rule 14 in STATIC_SYSTEM_PROMPT for how the
  // model is told to treat this block.
  const songbookSample = pickSongbookSample(lang, message);
  const songbookBlock = songbookSample
    ? `## 参考曲库（常备金曲，本次最多选 2 首，格式：歌名|歌手|年份）\n${songbookSample.text}`
    : null;

  // Separate from the 20-song "Recent Plays" block above (which also drives
  // the AI's artist-recency dedup, rule 6) — this is a much longer 60-day
  // lookback specifically to stop the same songbook entries resurfacing
  // week over week, now that a curated ~100-song-per-category pool gets
  // resampled repeatedly. LIMIT keeps this within the ~300-500 token budget
  // the phase spec targets.
  const excludeSongs = db.prepare(
    'SELECT DISTINCT song_name, artist FROM plays WHERE played_at >= ? ORDER BY played_at DESC LIMIT 100'
  ).all(Date.now() - 60 * 24 * 60 * 60 * 1000);
  const excludeBlock = excludeSongs.length
    ? `## 已听过（最近60天内播放过，本次一律不能选，无论是否来自参考曲库）\n${excludeSongs.map(s => `${s.song_name}-${s.artist}`).join('、')}`
    : null;

  // 2026-12: live chart/playlist songs (NCM) so picks aren't limited to the
  // model's memory + the static songbook. Already-played songs are removed
  // up front (normalized keys, so "X (Official MV)" counts as played X).
  const playedKeys = new Set(db.prepare('SELECT song_name, artist FROM plays').all()
    .map(s => songKey(s.song_name, s.artist)));
  const discovery = await pickDiscoverySample(lang, playedKeys);
  const discoveryBlock = discovery
    ? `## 新鲜候选（此刻榜单/热门歌单上的真实歌曲，格式：歌名|歌手|年份|来源；挑适合听众的，不必全用）\n${discovery.text}`
    : null;

  // Artists that dominated the last 30 days — the 10-song Recent Plays list
  // is too short to notice e.g. 15 Taylor Swift plays spread over weeks.
  const heavyArtists = db.prepare(
    `SELECT artist, COUNT(*) c FROM plays WHERE played_at >= ? AND artist != '' GROUP BY artist HAVING c >= 4 ORDER BY c DESC LIMIT 6`
  ).all(Date.now() - 30 * 24 * 60 * 60 * 1000);
  const heavyBlock = heavyArtists.length
    ? `## 常播歌手（最近30天播放很多次，除非听众点名，本次每位最多 1 首）\n${heavyArtists.map(a => `${a.artist}（${a.c}次）`).join('、')}`
    : null;

  // Everything below is per-user/per-request — none of it is byte-stable
  // across calls, so it stays in the user turn. The static persona/rules/
  // examples/output-format instructions live in SYSTEM_BLOCKS instead (see
  // above), where cache_control lets Anthropic cache that ~5000-token
  // prefix across every user's decide call.
  const dynamicPrompt = [
    // ② User taste + routines
    `## Listener Profile\n\n### Taste\n${taste || '(not set)'}\n\n### Routines\n${routines || '(not set)'}`,

    // ③ Environment
    `## Current Environment\nTime of day: ${context.timeOfDay}\nWeather: ${context.weather || 'unknown'}\nMood: ${context.currentMood || 'unknown'}\n\n## Remembered facts\n${memoryBlock}`,

    // ④ Play history
    `## Recent Plays\n${contextPlays}`,

    // ④.5 Avoid instruction
    ...(avoidInstruction ? [avoidInstruction] : []),

    // ④.6 Songbook reference pool + 60-day exclusion list (Phase 8I)
    ...(songbookBlock ? [songbookBlock] : []),
    ...(discoveryBlock ? [discoveryBlock] : []),
    ...(excludeBlock ? [excludeBlock] : []),
    ...(heavyBlock ? [heavyBlock] : []),

    // ⑤ Listener message
    `## Listener says\n"${message}"`,
  ].join('\n\n---\n\n');

  const langInstruction = lang === 'en'
    ? 'The listener wrote in English only, so write the "say" field entirely in English, with no Chinese characters.'
    : lang === 'yue'
    ? 'The listener wrote in Cantonese (粤语). Prefer Cantonese/Cantopop songs when they fit the request or mood. Your "say" field must be written in Chinese characters but with a Cantonese speaking tone and phrasing (colloquial Cantonese wording like 嘅/啦/㗎/唔使 is welcome) — do not translate it into standard Mandarin phrasing.'
    : 'The listener wrote in Chinese. Your "say" field must be in Chinese.';

  // getUserAiConfig throws AI_KEY_REQUIRED (own_only policy, no user key) —
  // propagate to the caller unwrapped, before any fallback handling below.
  const { provider, model, apiKey, ownKey } = getUserAiConfig(uid);

  let aiResult;
  try {
    aiResult = await aiComplete({
      provider,
      model,
      apiKey,
      system: SYSTEM_BLOCKS,
      messages: [{ role: 'user', content: langInstruction + '\n\n' + dynamicPrompt }],
      outputSchema: DJ_DECISION_SCHEMA,
    });
  } catch (e) {
    console.error('AI API error:', e.message);
    if (ownKey && (e.status === 401 || e.status === 403)) {
      throw Object.assign(new Error('您的 API Key 无效，请检查 Profile > API Keys 中的设置。'), {
        code: 'OWN_KEY_INVALID',
        status: e.status,
      });
    }
    return FALLBACK;
  }

  recordUsage({
    uid,
    type: 'claude',
    model: `${provider}/${model}`,
    inputTokens: aiResult.usage.input_tokens,
    outputTokens: aiResult.usage.output_tokens,
    cacheCreationInputTokens: aiResult.usage.cache_creation_input_tokens,
    cacheReadInputTokens: aiResult.usage.cache_read_input_tokens,
    ownKey,
  });
  const text = aiResult.text;

  try {
    const result = normalizeSongs(JSON.parse(text));
    console.log('[DJ say]', result.say);
    return result;
  } catch {
    // Strip markdown code fences if present
    const match = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (match) {
      try { return normalizeSongs(JSON.parse(match[1])); } catch {}
    }
    console.error('Failed to parse DJ decision:', text);
    return FALLBACK;
  }
}

// ── Onboarding profile generation ───────────────────────────────────────────
const LANGUAGE_LABELS = {
  mandarin: '华语/Mandarin',
  cantonese: '粤语/Cantonese',
  english: '英文/English',
  japanese_korean: '日韩/Japanese & Korean',
  mixed: '混着听/Mixed',
};
const SCENE_LABELS = {
  commute: '通勤/Commute',
  work_study: '工作学习/Work & Study',
  workout: '健身/Workout',
  chores: '做家务/Chores',
  before_sleep: '睡前/Before sleep',
  driving: '开车/Driving',
};
const SCHEDULE_LABELS = {
  early_bird: '早起型/Early bird',
  night_owl: '夜猫型/Night owl',
  irregular: '不固定/Irregular',
};
const STYLE_LABELS = {
  energetic: '热情活泼/Energetic & lively',
  warm: '温柔治愈/Warm & soothing',
  witty: '幽默毒舌/Humorous & sassy',
  concise: '简洁专业/Concise & professional',
};

function mapLabels(map, values) {
  const arr = Array.isArray(values) ? values : (values ? [values] : []);
  const mapped = arr.filter(Boolean).map(v => map[v] || v);
  return mapped.length ? mapped.join('、') : '(未选择)';
}

function parseOnboardingJSON(text) {
  try {
    return JSON.parse(text);
  } catch {
    const match = text.match(/```(?:json)?\s*([\s\S]*?)```/);
    if (match) {
      try { return JSON.parse(match[1]); } catch {}
    }
    return null;
  }
}

export async function generateOnboardingProfile(uid, answers) {
  const languages = mapLabels(LANGUAGE_LABELS, answers.languages);
  const artists = (answers.artists || '').trim() || '(未提供)';
  const scenarios = mapLabels(SCENE_LABELS, answers.scenarios);
  const schedule = SCHEDULE_LABELS[answers.schedule] || answers.schedule || '(未选择)';
  const style = STYLE_LABELS[answers.style] || answers.style || '(未选择)';

  const prompt = `你是 Claudio 电台的档案生成助手。根据新用户的引导问答，生成两份 markdown 格式的用户档案文件。

用户回答：
1. 常听语言：${languages}
2. 喜欢的歌手/乐队：${artists}
3. 常听场景：${scenarios}
4. 作息：${schedule}
5. 想要的 DJ 风格：${style}

请生成两份 markdown 内容：
- taste.md：总结用户的语言偏好、喜欢的歌手/乐队、以及由此推断出的音乐风格偏好；结尾加一行"DJ 说话风格偏好：${style}"
- routines.md：总结用户常听音乐的场景和大致作息

两份文件都用简体中文撰写，格式参考：
# My Taste

（正文，用简短的段落或列表）

只返回如下 JSON，不要有任何 JSON 之外的文字：
{"taste": "...", "routines": "..."}`;

  let taste, routines;
  try {
    const { provider, model, apiKey, ownKey } = getUserAiConfig(uid);
    const aiResult = await aiComplete({
      provider, model, apiKey,
      messages: [{ role: 'user', content: prompt }],
    });
    recordUsage({
      uid,
      type: 'claude',
      model: `${provider}/${model}`,
      inputTokens: aiResult.usage.input_tokens,
      outputTokens: aiResult.usage.output_tokens,
      cacheCreationInputTokens: aiResult.usage.cache_creation_input_tokens,
      cacheReadInputTokens: aiResult.usage.cache_read_input_tokens,
      ownKey,
    });
    const parsed = parseOnboardingJSON(aiResult.text);
    if (parsed?.taste && parsed?.routines) {
      taste = parsed.taste;
      routines = parsed.routines;
    }
  } catch (e) {
    console.error('[onboarding] AI generation failed:', e.message);
  }

  if (!taste || !routines) {
    taste = `# My Taste\n\n- 常听语言：${languages}\n- 喜欢的歌手/乐队：${artists}\n- DJ 说话风格偏好：${style}\n`;
    routines = `# My Routines\n\n- 常听场景：${scenarios}\n- 作息：${schedule}\n`;
  }

  fs.writeFileSync(path.join(DATA_DIR, 'users', uid, 'taste.md'), taste, 'utf8');
  fs.writeFileSync(path.join(DATA_DIR, 'users', uid, 'routines.md'), routines, 'utf8');

  return { taste, routines };
}

export { getTimeOfDay };
