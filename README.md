# AgentCut

**Trình dựng video dành cho AI agent**, có các tính năng của CapCut và Final Cut nhưng không có GUI bắt buộc. Agent điều khiển qua **CLI**
(`agentcut …`) hoặc **MCP** (`agentcut-mcp`), dựng video bằng timeline JSON, *nhìn* được kết quả (preview frame, contact sheet,
scopes, waveform) trước khi xuất file, và có thể giao lại cho người dựng bằng FCPXML / OpenTimelineIO.

Viết bằng **TypeScript**, chạy bằng Bun hoặc Node ≥ 22. Đồ hoạ dùng **Skia** (`@napi-rs/canvas`), video dùng **FFmpeg**.
Chạy trên **macOS, Windows và Linux**. Phiên bản hiện tại: 0.3.0 (MIT).

```
agent ──(MCP / CLI · JSON)──▶ ops / templates (add_clip, apply_template, add_captions, snap_to_beats…)
                               │ batch nguyên tử · validate kèm gợi ý sửa · undo/redo · revision + author
                               ▼
                         project.json  (tracks → clips)  ◀── agentcut ui (người dùng sửa cùng lúc)
              ┌────────────────┼──────────────────┬───────────────────────┐
              ▼                ▼                  ▼                       ▼
       preview_frame     contact_sheet      review / audio_check     render (N process song song, nối không mất chất lượng)
        scopes (JPEG)     (lưới frame)       motion_strip             mp4 · mov · webm · mkv · gif · audio · png/webp + sheet + LUFS
                                                                     export_timeline → FCPXML / OTIO
```

Tài liệu đầy đủ cho agent nằm ở [AGENTS.md](AGENTS.md) (cũng in ra bằng `agentcut guide` hoặc tool MCP `guide`). README này là phần tổng quan cho người.

## Cài đặt

Cần **FFmpeg ≥ 5.1** (kèm `ffprobe` trên PATH). `-fps_mode` cần 5.1; các filter `asegment` và `huesaturation` có từ 5.0. Bản cũ hơn bị từ chối với lỗi `missing_dependency`.

| Hệ điều hành | Cài FFmpeg |
|---|---|
| macOS | `brew install ffmpeg` |
| Windows | `winget install Gyan.FFmpeg` |
| Linux | `sudo apt install ffmpeg` (hoặc dnf/pacman) |

Kiểm tra bằng `ffmpeg -version`. Nếu gói của bản phân phối quá cũ (ví dụ 4.4 trên Ubuntu 22.04), nâng cấp gói hoặc tải build mới tại https://ffmpeg.org/download.html và đặt `ffmpeg` / `ffprobe` mới lên đầu PATH. Các build git/không nhận diện được phiên bản được phép chạy nhưng không được đảm bảo tương thích.

Sau đó chọn **một** trong ba cách:

**Cách 1: Node ≥ 22 (npm)**
```bash
git clone https://github.com/minhtri2710/agentcut && cd agentcut
bun install && bun run build      # tạo dist/cli.js và dist/mcp.js
npm install -g .                  # hoặc: npm link
agentcut guide
```

**Cách 2: file binary (không cần cài Node hay Bun để chạy)**
```bash
bun install && bun run build -- --compile   # tạo bin/agentcut; MCP: bin/agentcut mcp
```
Muốn binary cho hệ điều hành khác thì build trên chính máy đó, vì Skia là thư viện native.
Trên Windows, build tạo `bin/agentcut.exe` cùng `bin/icudtl.dat` (dữ liệu ICU mà Skia cần để dàn chữ). Khi chép binary đi nơi khác, chép cả hai file và để chúng cùng một thư mục.

**Cách 3: Bun, chạy thẳng từ source (để phát triển)**
```bash
bun install                       # cũng build trang của `agentcut ui` (src/ui/page.gen.ts, không nằm trong git)
scripts/ac guide
```
Sau khi pull hoặc sửa mã nguồn của trang, chạy `bun run ui` (hoặc `bun install`); `agentcut ui` chạy từ source sẽ từ chối trang thiếu hoặc cũ (lỗi `ui_not_built`).
Trên Windows (không chạy được script sh `scripts/ac`): `bun --no-install --no-env-file --config=scripts/bunfig.empty.toml src/cli.ts guide`.
`scripts/ac` (và lệnh trong [.mcp.json](.mcp.json)) chạy Bun với `--no-install --no-env-file --config=scripts/bunfig.empty.toml`, nên không đọc `bunfig.toml` / `.env` ở thư mục hiện tại và không tự cài package.

Thư mục project phải nằm trên volume có hard link (APFS, NTFS, ext4; không phải exFAT/FAT), nếu không sẽ lỗi `unsupported_fs`. File media thì để ở đâu cũng được.

### Thành phần tuỳ chọn

`agentcut capabilities` (mục `engines`) cho biết engine nào đang dùng được trên máy.

| Tính năng | Cần gì |
|---|---|
| Giọng đọc (TTS) — giọng hệ thống | macOS có sẵn `say` (giọng tiếng Việt `Linh`); Windows dùng SAPI có sẵn; Linux cần `espeak-ng` |
| TTS — piper (neural, chạy local) | `piper` trên PATH + `AGENTCUT_PIPER_MODEL=/path/voice.onnx` (hoặc `voice: "piper:/path/vi.onnx"`) |
| TTS — HTTP tương thích OpenAI | `AGENTCUT_TTS_URL` (ví dụ `http://localhost:8880/v1`) và/hoặc `AGENTCUT_TTS_KEY`; tuỳ chọn `AGENTCUT_TTS_MODEL` (mặc định `tts-1`), `AGENTCUT_TTS_VOICE` (mặc định `alloy`) |
| Phụ đề tự động (transcribe) | `whisper-cli` (whisper.cpp, `brew install whisper-cpp`) + `AGENTCUT_WHISPER_MODEL=/path/ggml-*.bin`, hoặc `pip install openai-whisper` |
| AI vision (xoá phông, reframe theo khuôn mặt, tracking) | [`uv`](https://docs.astral.sh/uv/) (hoặc `AGENTCUT_UV=/path/uv`). uv tự lấy Python 3.12/3.13 và các package khi chạy lần đầu; model chỉ tải khi có `--allow-download` (xem [AI vision](#ai-vision-tuỳ-chọn)) |

## Kết nối agent

**Claude Code:**
```bash
claude mcp add agentcut -- agentcut-mcp
```
Khi mở repo này trong Claude Code thì file [.mcp.json](.mcp.json) (chạy MCP từ source) và skill [.claude/skills/agentcut](.claude/skills/agentcut/SKILL.md) đã được cấu hình sẵn.

**Claude Desktop, Cursor, Windsurf và các MCP client khác:**
```json
{ "mcpServers": { "agentcut": { "command": "agentcut-mcp" } } }
```
Nếu dùng binary thì đổi thành `{ "command": "/path/bin/agentcut", "args": ["mcp"] }`.

**Agent chỉ có shell** (Codex CLI, Aider, script…): dùng thẳng CLI. Mỗi lệnh in ra đúng một object JSON. Bắt đầu bằng `agentcut guide`.

MCP server chạy qua stdio, có **47 tool** (bằng với CLI): `guide`, `capabilities`, `ops_reference`, `timeline_schema`, project (`create_project`, `open_project`, `project_info`, `apply_ops`, `propose_alternatives`, `validate`, `undo`, `redo`, `import_files`, `package_project`), khoảnh khắc và video ngắn (`index_moments`, `find_moments`, `suggest_shorts`, `make_shorts`), xem và kiểm tra (`preview_frame`, `contact_sheet`, `scopes`, `review`, `audio_check`, `motion_strip`, `suggest_layout`, `view_image`), xuất (`render`, `render_status`, `cancel_job`, `export_timeline`, `export_captions`), vision (`prepare`, `analyze_subject`, `cache`), phân tích (`probe_media`, `analyze_beats`, `analyze_scenes`, `analyze_silence`, `measure_loudness`, `transcribe`), giọng và font (`tts`, `list_voices`, `list_fonts`) và feedback (`report_feedback`, `feedback_summary`, `resolve_feedback`). Các tool preview trả về ảnh thật; `render` và `prepare` chạy nền, trả `job_id` để hỏi bằng `render_status`.

## Ví dụ: video promo 9:16 chỉ với một lệnh

```bash
agentcut init promo --preset reels && cd promo        # trả về "revision": 0
agentcut op apply_template name=promo --author my-agent --revision 0 --json '{
  "media": ["/abs/hero.mp4", "/abs/detail.jpg", "/abs/usage.mp4"],
  "hook": "Ra mắt sản phẩm mới", "points": ["Nhẹ hơn 30%", "Pin 2 ngày"],
  "cta": "Mua ngay", "music": "/abs/song.mp3"}'
agentcut info --text              # timeline dạng chữ gọn
agentcut sheet --guides           # agent xem contact sheet (có vùng an toàn 9:16)
agentcut review                   # lint: chữ ngoài vùng an toàn, shot quá ngắn, frame đen…
agentcut review --loop            # thêm điểm nối khi video phát lặp: khung cuối cạnh khung đầu, hình và tiếng
agentcut render --draft           # bản nháp nhanh (nửa độ phân giải)
agentcut render -o final.mp4      # bản cuối, kèm contact sheet và số đo LUFS
```

Template sinh ra các clip bình thường, nên agent sửa tiếp được: đổi chữ, thay clip, thêm hiệu ứng, `undo`. Có 5 template: `promo`, `slideshow`, `beat_montage`, `quote`, `listicle` (tham số: `agentcut capabilities`). Thêm ví dụ trong [examples/](examples/).

### Revision và author

Mọi lệnh ghi vào lịch sử (`apply`, `op`, `add`, `set`, `rm`, `undo`, `redo`, `beats --markers`; MCP: `apply_ops`, `undo`, `redo`) đều bắt buộc có `--revision N`: revision bạn đọc lần cuối, lấy từ `agentcut info` hoặc từ `revision` trong kết quả của lệnh trước (`init` trả về 0). Thiếu thì lệnh lỗi `missing_revision`; nếu project đã đổi, lệnh lỗi `conflict`, nêu ai đã đổi gì, và không sửa gì cả. Dry run, lệnh chỉ đọc và `prepare` không cần revision.

Trên CLI, các lệnh đó (và `prepare`) còn cần `--author NAME` hoặc biến `AGENTCUT_AUTHOR`; thiếu thì lỗi `missing_author`. Tên tác giả được ghi vào lịch sử (`agentcut history`), để người và agent biết ai đã sửa gì. Qua MCP, author là tên client khai báo khi kết nối.

Agent (`apply_ops` qua MCP, CLI `apply` / `op` / `rm`) không xóa nhầm được một phần lớn timeline: batch làm mất ít nhất 3 clip, chiếm từ một nửa số clip hoặc nửa tổng số giây (tính trên mọi clip, và tính riêng clip có media), bị từ chối với mã `large_delete`, không lưu gì. Clip chỉ bị di chuyển, cắt đôi, trim, đổi tên, gom hay bung compound, tách tiếng thì không tính; `remove_silence`, `remove_fillers` và tạo lại phụ đề vẫn chạy. Khi người dùng thật sự muốn xóa: thêm `allow_large_delete` (CLI `--allow-large-delete`) hoặc liệt kê đủ các clip bị xóa trong `only`. Thao tác của người trong editor, undo/redo và batch người duyệt ở chế độ review không bị chặn.

## Tính năng so với CapCut / Final Cut

| Nhóm | AgentCut |
|---|---|
| Dựng | magnetic timeline (Final Cut), **connected clips** (`attach_to`), `match_duration`, `until_end`, gap, split, trim, freeze frame, reverse, loop, speed, **speed ramp** (keyframe tốc độ), **đường cong easing tự chọn** (cubic Bezier `[x1,y1,x2,y2]` như CSS, dùng được ở mọi chỗ nhận tên easing: keyframe, enter/exit, transition, reveal; kéo hoặc gõ số trong web UI), duplicate, marker, nhiều track, undo/redo |
| Dựng chuyên nghiệp | **tách tiếng** (`detach_audio` / `attach_audio`), **J-cut / L-cut**, **slip / roll / slide**, **compound clip** (`make_compound` / `expand_compound`, regroup); split/trim giữ tiếng đã tách luôn khớp hình |
| Loại clip (10) | video, image, text, captions, shape, color (solid/gradient), lottie, audio, gap, compound |
| Transition (22) | crossfade, dip đen/trắng, **flash, glitch, zoom blur, spin**, zoom, circle, blur, slide/push/wipe theo 4 hướng |
| Chữ | **10 mẫu chữ** (title_bold, subtitle_box, neon, gradient, lower_third, quote, typewriter, sticker, outline, cinematic), font hệ thống bất kỳ, tự lấy glyph từ font khác khi thiếu dấu tiếng Việt, chữ CJK, emoji, stroke, glow, gradient, nền bo góc |
| Hiệu ứng vào/ra (19) | fade, pop, bounce, flip, typewriter, hiện từng từ, slide/wipe 4 hướng, zoom in/out, blur, drop, spin |
| Phóng vào chi tiết | `add_zoom` và `suggest_zooms` cho video quay màn hình, xem bên dưới |
| Chuyển động (11) | ken_burns, ken_burns_out, zoom_slow, pan 4 hướng, pulse, float, sway, shake |
| Nhòe chuyển động | tắt mặc định; bật cho cả video (`set_settings motion_blur=true`) hoặc từng clip (`motion_blur`, thắng thiết lập chung), màn trập 180°. Làm nhòe những gì bản dựng di chuyển (keyframe, enter/exit, motion, transition), không nhòe chuyển động có sẵn trong cảnh quay. Hợp cho trượt nhanh, whip, xoay, zoom; không nên dùng cho chuyển động chậm, chữ nhỏ, quay màn hình. Xuất video lâu hơn; FCPXML/OTIO chỉ mang theo khi nướng |
| Phụ đề | 6 mẫu (tiktok, bold_pop, pill, clean, reveal, neon), 4 kiểu (karaoke, word, reveal, line); nguồn: word timing, SRT/VTT, whisper (bám theo các clip đã cắt); xuất `.srt`/`.vtt` hoặc track phụ đề mềm trong video; không chỉ định vị trí thì `add_captions` tự đặt tránh nút của ứng dụng và khuôn mặt (từ phân tích đã lưu sẵn), kết quả nói rõ đã đổi gì (`place`), còn vướng gì (`unclear`) và chưa kiểm được gì (`unchecked`) |
| Hiệu ứng (16) | glitch, RGB split, flash, film grain, zoom blur, vignette, VHS, letterbox, strobe, blur, b&w, invert, hue, brightness, contrast, saturate; áp cho từng clip hoặc cả video, có cửa sổ thời gian |
| Màu | **16 look** (10 look cơ bản: cinematic, warm, cool, vintage, bw, vivid, fade, teal_orange, moody, pastel + 6 film stock: kodak_gold, portra, velvia, cinestill, bleach_bypass, kodachrome), exposure, contrast, saturation, vibrance, temperature/tint, lift/gamma/gain, curves, HSL theo dải màu; filter: eq, LUT .cube, chromakey, chống rung, khử nhiễu, sharpen, lật; `match_color` khớp phơi sáng/nhiệt độ/sắc thái của một clip theo clip khác (không chọn vùng thì chỉ là ước lượng; trong web UI, tab Màu → “Chọn vùng để so…” cho vẽ khung lên cùng một vật ở hai hình, chọn cả thời điểm), nguồn HDR (PQ/HLG) và BT.2020, cả video lẫn ảnh tĩnh, được chuyển về BT.709; file xuất gắn tag BT.709 |
| Bố cục | **fit "blur"** (video ngang trong khung dọc, nền mờ), cover/contain/fill/none, focus để reframe, **mask** (rect, tròn, elip, tim, sao, linear, mirror; feather, invert), viền theo mask, đổ bóng, bo góc, 10 blend mode, keyframe đầy đủ (x, y, scale, rotation, opacity, blur, volume, speed, focus) |
| Đồ hoạ | 8 shape (rect, circle, ellipse, star, heart, arrow, triangle, line), nền màu hoặc gradient, **Lottie** |
| Âm thanh | trộn nhiều track, ducking theo role (nhạc -20 dB dưới giọng), fade, transition crossfade cả tiếng của hai clip nó nối khi clip trước kết thúc trong transition, như trên storyline (equal power, như audio crossfade trong FCPXML); clip trước còn chạy tiếp sau transition thì giữ nguyên tiếng, hai tiếng cộng lại, automation volume, speed giữ cao độ, đảo ngược, denoise, EQ (preset hoặc band), compressor, pan, pitch, normalize, `enhance_voice` một lệnh, `align_sound` đặt đúng tiếng va của hiệu ứng vào thời điểm chọn, `add_sound_effect` tự tổng hợp whoosh / riser / pop / hit, thư mục âm thanh và nhạc của riêng bạn (`agentcut sounds add`, tìm bằng `find_sounds` hoặc tab Âm thanh, đặt bằng `place_sound` đúng nhịp nhạc; thư mục chỉ được đọc; thư viện lớn được đo dần, mỗi lần tìm khoảng 20 giây và cho biết còn bao nhiêu tệp). Dùng thư mục của bạn khi nó có đúng tiếng cần; không thì dùng `add_sound_effect` ngay trên máy (whoosh cho chỗ chuyển cảnh, riser trước khi lộ điều bất ngờ, pop khi tiêu đề hiện, hit cho khoảnh khắc chính; vài cái mỗi video, đừng gắn vào mọi chỗ cắt; nghe thử: tab Âm thanh trong `agentcut ui` hoặc `agentcut sfx whoosh -o a.wav`), **tách giọng/nhạc AI** (`separate_audio`, Spleeter 2-stems), track làm bus, chuẩn loudness 2-pass về -14 LUFS |
| Quay chậm mượt (tuỳ chọn) | `smooth_slow_motion` cho clip video phát chậm: tạo khung hình xen giữa (optical flow của FFmpeg) thay vì lặp khung; tắt mặc định, không cần model; hợp với máy quay di chuyển, chữ, khói, nước và vật ít động, có thể nhoè ở tay chân cử động nhanh và vật đang quay |
| Giọng đọc | `add_voiceover` (TTS từng câu, kèm phụ đề khớp thời gian thật), 3 provider: giọng hệ thống, piper, HTTP tương thích OpenAI |
| AI vision (tuỳ chọn) | **xoá phông** (`remove_background`, **6 model matte** gồm `rvm_mobilenetv3` ổn định theo khung hình), **auto reframe** theo khuôn mặt (YuNet) hoặc vùng nổi bật (mỗi cảnh của nguồn đóng khung riêng: khung nhảy đúng ở khung hình đầu của cảnh mới, không lia ngang qua chỗ cắt), **track_to** (chữ/overlay bám theo vật thể; khung `box` chỉ được theo trong cảnh đã vẽ nó: sang cảnh khác phần bám đứng yên và kết quả `untracked` ghi đoạn nào, hãy `split_clip` rồi `track_to` từng phần), **pin_to** (logo/hình nằm trên mặt phẳng nghiêng bám theo mặt đó khi cảnh quay chuyển động) |
| Tự động | 5 template, `snap_to_beats`, `remove_silence`, `remove_range`, `cut_words` (cắt theo lời, xem bên dưới), `rough_cut` (cắt thô video nói, xem bên dưới), `restore_range` (đặt lại đoạn đã cắt ngay sau một clip, hoặc đầu và cuối clip, mà không cần undo, giữ nguyên các sửa đổi về sau; trên track tự do, sau khi cắt thì các đoạn phía sau của cùng clip được dồn sát lại, kéo theo những gì ghim vào chúng, còn clip và track không liên quan đứng yên, và khôi phục thì đẩy chúng về chỗ cũ; cắt riêng tiếng đã tách của một hình thì tiếng của hình kế tiếp vẫn đi cùng hình đó; thao tác bị từ chối nếu phải đẩy một thứ về trước giây 0 hoặc một clip có vị trí hay độ dài đi theo thứ khác (`cannot_move`), hoặc đè lên clip khác cùng track (`cut_overlap` khi cắt, `restore_overlap` khi khôi phục); J-cut hoặc L-cut ngay chỗ cắt sẽ phát phần đã bỏ chồng lên tiếng của đoạn bên cạnh, không có fade 5 ms, và `restore_range` từ chối với `audio_misaligned`; chỗ bị cắt ở đầu hoặc cuối clip thì dùng `trim_clip` với số âm; chỗ cắt nào cũng được fade 5 ms mỗi bên khi render để không lụp bụp, còn FCPXML/OTIO thường giữ cắt thẳng và báo trong `approximated`, còn `--bake` thì render tiếng của các clip đó), `remove_fillers` (cắt "um", "uh", "ờ", "ừm": transcript cho biết từ nào là từ đệm, chỗ cắt lấy theo âm thanh giữa hai khoảng ngắt; hai giới hạn: engine nhận giọng, nhất là Whisper, thường bỏ từ đệm khỏi transcript nên không tìm được, và từ đệm nói liền với từ trước hoặc sau thì được giữ lại và liệt kê trong `left_in`, chỉ kèm mốc gần đúng `near` để nghe lại, không phải điểm cắt), `add_voiceover`, `add_sequence`, `until_end`, `end_at` |
| Phân tích | beat/tempo/bar (FFT viết bằng TS), cắt cảnh, khoảng lặng, loudness, transcript, chủ thể (`analyze_subject`) |
| Tự kiểm tra | contact sheet, preview frame (guides, phóng to một vùng), **scopes** (waveform, vectorscope, histogram + số đo), **review** (lint biên tập có mốc thời gian, gồm chữ che khuôn mặt `text_over_face`), **audio_check** (ảnh waveform + mix + spectrogram, clipping, true peak, khoảng lặng, nhạc chưa duck, tiếng bị triệt tiêu khi phát mono), **motion_strip** (10 frame liên tiếp mỗi transition) |
| Điểm nối khi lặp | `review --loop` (MCP `review loop=true`, web UI: **Kiểm tra điểm lặp**, hoặc đặt `set_settings loop_playback=true`): đo cú nhảy hình, khung đen hay mờ ở hai đầu, tiếng click, khoảng lặng, chênh mức tiếng và lệch nhịp ở chỗ khung cuối quay về khung đầu; clip `loop=true` luôn được kiểm tra chỗ nó bắt đầu lại. Không phân biệt được: bỏ mất đúng một khung, lặp một khung trong cảnh chậm hay nhiễu, vật nhỏ nhảy trên nền đứng yên, cắt cảnh cố ý với lỗi. Trình phát có thể tự thêm khoảng ngừng giữa hai lần phát, không đo được |
| Xuất file | mp4 H.264 / **HEVC**, mov ProRes 422 / **ProRes 4444 có alpha**, webm VP9 (có alpha), mkv, gif, **chỉ audio** (wav/mp3/m4a/aac/flac), **một frame** png/webp (giữ alpha) · render một đoạn (`--start/--end`) · tự động kiểm tra `qa` sau render, gồm cảnh báo hình nháy quá 3 lần/giây (WCAG 2.3.1; chỉ là sàng lọc, không chứng nhận video an toàn) |
| Chuyển cho người dựng | **FCPXML 1.10** (Final Cut Pro, khớp DTD chính thức) và **OpenTimelineIO** (DaVinci Resolve, Premiere, Avid): cắt, in-point, crossfade, speed, title, connected clip, volume (chỉ FCPXML); phần không chuyển được liệt kê trong `skipped` (không xuất) và `approximated` (xuất dưới dạng khác). Tuỳ chọn **nướng** (`--bake`, tắt mặc định): những phần đó được render thành media ProRes/WAV cạnh tệp dự án để hình và tiếng giống bản render |
| Làm việc cùng người | `agentcut ui`: web UI local (dashboard quản lý project, media pool kéo-thả, thư viện look/effect/transition/text/caption/template có preview, timeline có thumbnail/waveform/lock, viewer, inspector dạng form & JSON, keyframe, compound, ghim logo hoặc hình lên mặt phẳng nghiêng bằng cách kéo bốn góc trên khung hình rồi bám theo cảnh quay, transcript cắt theo chữ, danh sách gợi ý chỗ cắt (tiếng đệm, chỗ ngừng dài, câu nói lại) để duyệt rồi áp dụng, và bấm vào từ đã cắt cạnh clip để khôi phục, review/history, export dialog kèm QA, và chat panel điều khiển agent CLI cục bộ, gửi kèm clip đang chọn và đoạn vào/ra làm ngữ cảnh) |

Những gì dự định làm và các giới hạn đã biết: [backlog.md](backlog.md) (tiếng Anh).

Danh sách đầy đủ, đúng tên field: `agentcut capabilities`, `agentcut schema`, `agentcut ops` (mọi op).
Chỉ cần một phần: `agentcut ops split_clip trim_clip` (đúng tên op) · `agentcut ops --search "cut silence"` (tìm theo từ tiếng Anh; in đầy đủ các op khớp nhất, các op còn lại chỉ ghi tên) · `agentcut schema video` (một loại clip). Với MCP: `ops_reference` nhận `names` hoặc `search`, `timeline_schema` nhận `type`.

## Phóng vào chi tiết video quay màn hình

Trong video quay màn hình, chỗ đang gõ chữ hay menu vừa mở thường quá nhỏ khi xem trên điện thoại. Op `add_zoom` phóng vào một phần của hình rồi lùi ra, ngay trong khung của clip; các lần phóng gần nhau đi thẳng từ chỗ này sang chỗ kia. AgentCut **chỉ gợi ý**, bạn xem rồi mới áp dụng:

```bash
agentcut suggest-zooms vid1          # MCP suggest_zooms: liệt kê lúc nào, phần nào, vì sao; không sửa gì
agentcut apply ops.json --author me --revision 3   # các "op" bạn giữ lại, một bước hoàn tác
agentcut op add_zoom id=vid1 region='["10%","20%","40%","40%"]' start=3 end=7 --author me --revision 4   # tự làm một lần
```

Trong web UI: chọn clip, tab Cơ bản → **Phóng vào chi tiết…**: xem từng gợi ý, bỏ, sửa khung và thời gian, xem thử một khung hình, hoặc tự vẽ một khung.

Giới hạn: gợi ý đọc từ thay đổi trong hình (không hiểu nội dung), mới chỉ đo trên video màn hình dựng bằng mã, chưa thử trên bản quay thật; menu mở đè lên video đang chạy có thể bị bỏ sót; với cảnh quay không phải màn hình thì đừng tin gợi ý. Cuộn trang, chuyển trang, video trong cửa sổ, vòng xoay chờ, đồng hồ và con trỏ đi lại được bỏ qua.

## Cắt theo lời và những lần nói lại

`agentcut words ID` (MCP `clip_words`) đọc lời của một clip video hoặc âm thanh: từng từ với vị trí trong bản chép lời và mốc trên timeline, cùng các câu được nói hơn một lần (nói lại từ đầu, nói lặp, tự sửa sau "à nhầm", nói lắp), lần nào nên giữ và vì sao. Chưa có bản chép lời thì lệnh này nhận dạng và lưu lại. Sau đó cắt theo vị trí từ, không phải tính giây trên timeline, mỗi lần gọi là một bước hoàn tác:

```bash
agentcut words vid1
agentcut op cut_words id=vid1 transcript=HASH ranges='[[4,7]]' --author me --revision 3
```

Vết cắt nằm trong chỗ ngừng của âm thanh chứ không theo mốc từ của engine; chỗ không có chỗ ngừng được đánh dấu `approximate`, hãy nghe lại. File nguồn hoặc bản chép lời đã đổi thì lệnh bị từ chối (`stale_transcript`), không cắt nhầm. Kết quả kèm các lệnh `restore_range` để lấy lại từng đoạn, kể cả đoạn ở đầu hoặc cuối clip (`from` / `to`). Trong web UI, tab Lời thoại gạch lượn sóng và đánh số các lần nói bị bỏ, liệt kê từng câu nói lại với nút giữ một lần.

Giới hạn: đây là một quy tắc trên bản chép lời, mới chỉ đo trên câu tự soạn và giọng máy, chưa thử trên tiếng nói thật. Nó bỏ sót khi nói lại rồi đi tiếp khác hẳn, phần lớn kiểu lắp hai từ, và lần nói thứ hai bị bỏ dở. Engine nhận dạng (nhất là whisper với tiếng Việt) thường chỉ chép một lần câu được nói hai lần, khi đó không có gì để tìm: hãy nghe lại.

## Cắt thô video nói

Một danh sách duy nhất gồm tiếng đệm, chỗ ngừng dài và câu nói lại của một clip. AgentCut **chỉ gợi ý**: chưa cắt gì cho tới khi bạn chọn, và các chỗ đã chọn được cắt trong một bước hoàn tác.

```bash
agentcut suggest-cuts vid1        # MCP suggest_cuts: từng chỗ với mốc giờ, loại, lời và lý do; không sửa gì
agentcut op rough_cut id=vid1 list=HASH cuts='[1,3]' --author me --revision 3
```

Trong web UI: tab Lời thoại → Nhận dạng lời → **Gợi ý chỗ cắt**. Đánh dấu từng chỗ hoặc cả loại, nghe bản hiện tại và bản sau khi cắt, xem tổng thời gian ngắn đi rồi **Áp dụng**. Chỗ đáng ngờ (không có chỗ ngừng quanh đó, hoặc không chắc là nói lại) để trống sẵn. Chỗ ngừng dài hơn 1 giây được rút còn 0,5 giây (CLI đổi bằng `--min-silence`, `--keep-silence`).

Giới hạn: mới đo trên câu tự soạn và giọng máy, chưa thử trên tiếng nói thật; không phân biệt được chỗ ngừng cố ý với chỗ ngừng thừa; engine thường bỏ tiếng đệm khỏi bản chép lời nên không tìm được; tiếng đệm nói liền với từ bên cạnh không được gợi ý (liệt kê riêng kèm lý do); phần nghe thử là tiếng gốc của file, chưa có tốc độ, âm lượng hay hiệu ứng của clip.

## Quay chậm mượt

Clip phát chậm hơn mức số khung hình của nguồn đủ dùng thì mặc định lặp khung. Bật `smooth_slow_motion` để thay bằng khung hình xen giữa:

```bash
agentcut set vid1 speed=0.5 smooth_slow_motion=true --author me --revision 3
agentcut prepare --author me      # tạo khung hình (một lõi CPU; op trả về thời gian ước tính)
agentcut frame 1.2                # xem kỹ trước khi xuất
```

Trước khi `prepare`, xem thử vẫn lặp khung (kết quả ghi `smooth_missing`), còn render lỗi `not_prepared`. Hãy nhìn bàn tay, cử chỉ nhanh và vật đang quay: chỗ nào nhoè hoặc nhân đôi thì tắt. Không dùng được cho clip tốc độ thường hoặc nhanh, nguồn đã đủ khung, clip đứng hình, lặp, xoá phông, nguồn trong suốt hoặc có frame rate thay đổi. Nguồn HDR và 10-bit được chuyển sang BT.709 8-bit. FCPXML/OTIO chỉ mang theo khi nướng (`--bake`).

## AI vision (tuỳ chọn)

**Ghim logo lên mặt phẳng đang chuyển động** (biển hiệu, màn hình, mặt hộp): cho bốn góc của hình trên mặt đó tại một thời điểm (trên-trái, trên-phải, dưới-phải, dưới-trái; px canvas hoặc %), `pin_to` bám theo mặt đó cả hai chiều trong một cảnh quay và ghi `keyframes.corners`.

```bash
agentcut op pin_to id=logo1 target=vid1 corners='[[612,300],[1010,322],[995,640],[600,610]]' at=2 --author me --revision 3
agentcut prepare --author me
```

Kết quả ghi đoạn nào bám được (`followed`) và đoạn nào không, vì sao (`not_followed`: bị che, ra khỏi khung, thiếu chi tiết, sang cảnh khác, nhìn nghiêng quá). Mặt phẳng cần có chi tiết trên đó (tấm trơn một màu sẽ bị từ chối). Vật đi ngang trước mặt phẳng không che logo. Độ chính xác mới đo trên cảnh dựng tổng hợp, chưa đo trên video quay thật.

Trong `agentcut ui`: chọn clip ảnh, video, chữ hoặc hình, bấm **Ghim lên bề mặt** ở bảng bên phải, kéo bốn góc trên khung hình (hoặc dùng phím mũi tên), chọn video rồi bấm **Bám theo bề mặt**. Mỗi thay đổi là một bước hoàn tác.

`auto_reframe`, `remove_background`, `track_to` và `pin_to` chỉ ghi lại yêu cầu (`pending`) nên chạy ngay. Phần tính toán chạy riêng:

```bash
agentcut op remove_background id=vid2 model=u2net_human_seg --author me --revision 3
agentcut prepare --status                         # model nào cần tải, dung lượng bao nhiêu
agentcut prepare --allow-download --author me     # tải model (kiểm tra sha256), tính matte/track, ghi keyframe
```

Cho tới khi `prepare` chạy xong, preview và render video lỗi ngay với mã `not_prepared` (render chỉ audio thì không). Helper Python chạy qua `uv run`, không bao giờ tự tải gì; AgentCut tự tải model và kiểm tra sha256 + kích thước đã ghim. Model nằm ở `~/.cache/agentcut/models` (đổi bằng `AGENTCUT_CACHE`), kết quả cache trong `.agentcut/cache` của project; dọn bằng `agentcut cache prune`. Bảng màu HDR (LUT) và phân tích tạo khi không mở project nằm trong `~/.cache/agentcut`, dùng chung cho mọi project và được tạo lại khi cần; chỉ `agentcut cache prune --area shared` mới xoá chúng, còn model đã tải thì không bao giờ bị xoá. `cache info` cảnh báo khi tệp tạo ra của một project vượt 5 GB, không tự xoá gì. Lời thoại đã nhận dạng (`words-*.json`) và danh mục khoảnh khắc (`moments-*.json`) cũng nằm ở đó; dọn thường giữ lại những tệp thuộc media của timeline, và giữ tất cả khi có tệp media đang thiếu (rút ổ đĩa, đổi tên thư mục). Không cài uv thì các op này lỗi `missing_dependency`.

## Tách giọng nói và nhạc

`separate_audio` giữ lại chỉ giọng nói hoặc chỉ nhạc của một clip (trong giao diện web: tab Âm thanh, mục "Chỉ giữ"). Mặc định là Spleeter (2 model 39 MB, nhanh). Có thêm lựa chọn Mel-Band RoFormer, chậm và nặng hơn nhưng sạch hơn:

```bash
agentcut op separate_audio id=vid1 stem=voice model=roformer --author me --revision 3
agentcut prepare --status                         # cần tải gì, ước tính thời gian, bộ nhớ, đĩa
agentcut prepare --allow-download --author me     # tải (kiểm tra sha256) rồi tách
```

Nên dùng khi nhạc nghe rõ dưới hoặc đè lên một giọng nói quan trọng; không nên dùng cho bản nháp nhanh. Trên tiếng tổng hợp (giọng máy đọc trên nhạc), giọng tách ra gần bản gốc hơn Spleeter 10-14 dB (khoảng 5 dB khi nền là nhiễu); **chưa thử trên giọng người thật**.

- Tải lần đầu: model 913 MB và các gói Python của PyTorch (tải 218 MB trên macOS, 250 MB trên Windows, 310-360 MB trên Linux; khoảng 0,85-1,3 GB sau khi giải nén). Chỉ tải khi có `--allow-download` hoặc bạn bấm xác nhận.
- Bộ nhớ 4-5 GB; máy dưới 8 GB bị từ chối (dùng Spleeter). Không chạy được trên Mac Intel, macOS cũ hơn 14, Windows ARM.
- Thời gian đo trên Apple M2: khoảng 50 giây cho mỗi phút âm thanh (GPU), khoảng 2,5 phút bằng CPU; máy đang bận có thể lâu gấp 3. Windows và Linux chạy bằng CPU và **chưa được thử với model thật**. Kết quả CPU và GPU khác đôi chút.
- Giấy phép: thẻ model ghi MIT; dữ liệu huấn luyện không được công bố. Gói bs-roformer (MIT) được cài như thư viện, không sao chép mã.

## Vì sao thân thiện với agent

| Tính năng | Lợi ích |
|---|---|
| Mỗi lệnh in đúng 1 JSON, exit code 0 ok · 1 lỗi edit/validate · 2 sai cú pháp · 3 lỗi nội bộ | Agent parse được kết quả, không phải đoán |
| Lỗi có `code`, `path`, `hint` ("did you mean 'crossfade'?"); field lạ bị từ chối, không bị lờ đi | Agent tự sửa sau một lần đọc lỗi |
| Batch nguyên tử: batch gây lỗi validation bị từ chối toàn bộ | Project lúc nào cũng render được |
| Revision + author trên mọi lệnh ghi | Agent và người (hoặc nhiều agent) không ghi đè lên nhau; `conflict` nói rõ ai đã đổi gì |
| Template + preset + giá trị mặc định hợp lý | Op ngắn, tốn ít token |
| Magnetic timeline + `attach_to` + `match_duration` + `until_end` + `at:"end-2"` | Không phải tự tính thời gian; cắt lại theo beat thì chữ vẫn đi theo clip |
| `info --text` (timeline dạng chữ gọn) | Đọc toàn bộ project với ít token |
| MCP trả ảnh thật (preview, contact sheet, scopes, waveform); render/prepare chạy nền có `render_status` | Agent nhìn được kết quả; MCP không bị timeout |
| `review`, `audio_check`, `motion_strip` | Kiểm tra được những gì một frame tĩnh không cho thấy |
| Render trả về contact sheet và LUFS | Có bằng chứng để kiểm tra, không chỉ dựa vào exit code |
| `guide` · `schema` · `ops` · `capabilities` · `fonts` · `voices` | Tự mô tả: agent không phải đoán tên field |
| Ctrl-C / SIGTERM dừng lệnh, dọn file tạm và vẫn in một JSON (`aborted`) | Agent luôn biết lệnh đã dừng vì sao |

## Lệnh CLI

| Nhóm | Lệnh |
|---|---|
| Project | `init DIR [--preset reels\|youtube\|square\|portrait\|4k]` · `info [--text]` · `validate` · `undo [n]` · `redo [n]` · `history` |
| Sửa | `apply FILE\|- [--dry-run]` · `op NAME key=value…` · `add key=value…` · `set ID key=value…` · `rm ID [--ripple]` |
| Xem | `frame T [--guides] [--region x,y,w,h]` (phóng to một vùng) · `sheet [--every 1\|--times a,b\|--count 12] [--guides]` · `scopes T` |
| Kiểm tra | `review [--beats music] [--loop]` · `audio [--spectrogram]` · `motion [--start S --end S]` |
| Chọn đoạn theo lời | `moments index [--words]` · `read-speech [--query "lời"] [--from N]` · op `add_passages` |
| Video ngắn | `moments index [--words]` · `shorts suggest [--min S] [--max S]` · `shorts make --picks JSON -o DIR` |
| Vision | `prepare [--status] [--allow-download]` · `subject F` · `cache [info\|prune]` |
| Xuất | `render [-o out.mp4…] [--draft] [--codec …] [--subtitles] [--start S --end S]` · `captions -o subs.srt` · `export -o edit.fcpxml\|edit.otio [--bake [--dry-run]]` |
| Phóng to màn hình | `suggest-zooms ID` |
| Phân tích | `probe F` · `beats F [--full] [--markers]` · `scenes F` · `silence F` · `loudness F` · `transcribe F [--language vi]` |
| Giọng / font | `tts "text" -o out.wav [--voice Linh]` · `voices [--lang vi]` · `fonts [query]` |
| Người dùng | `ui [DIR] [--port 4810]` |
| Tham chiếu | `guide` · `schema [TYPE]` · `ops [NAME… \| --search "…"]` · `capabilities` · `mcp` |
| Feedback | `feedback add\|summary\|list\|resolve` |

Cờ chung: `-p/--project DIR` (hoặc `AGENTCUT_PROJECT`, hoặc thư mục gần nhất có `project.json`), `--pretty`. Chi tiết từng cờ: `agentcut help`.

## Dựng một video từ những câu đã chọn

Để lấy các đoạn hay nhất của một buổi nói chuyện dài vào **một** timeline mà không phải tính giây:

Trong trình sửa web (`agentcut ui`): **Media → Khoảnh khắc → Chọn đoạn lời**. Đọc và tìm trong lời, nghe từng câu, chọn một câu hoặc một dãy, đặt tiêu đề và lý do, đổi thứ tự rồi bấm **Thêm vào timeline** (một bước hoàn tác). Timeline không đổi trước đó. Bản ghi chưa có lời thì hộp thoại có nút chép lời.

Bằng CLI:

```bash
agentcut moments index --words                 # một lần: chép lời và đo âm thanh
agentcut read-speech --query "ghế lung lay"    # các câu được đánh số, tìm có dấu hoặc không dấu
agentcut apply picks.json --revision N --author ban   # thêm --dry-run để xem lời, độ dài và cảnh báo trước
```

```json
[{"op":"add_passages","asset":"talk","transcript":"<từ read-speech>","picks":[{"first":12,"last":14,"title":"Cách sửa","reason":"nói rõ nhất"},{"first":3}]}]
```

Mỗi lựa chọn thành một clip, đặt theo đúng thứ tự đã đưa, trong một bước hoàn tác; tiêu đề và lý do nằm trong `name` và `note` của clip. Mép cắt nằm trong khoảng lặng đo được; chỗ không đo được khoảng lặng (nhạc hoặc ồn to như giọng nói) sẽ có cảnh báo, hãy nghe lại chỗ đó. Lời và số câu lấy từ bản chép lời, nên engine nghe nhầm thì chữ cũng nhầm.

## Một video dài -> nhiều video ngắn (shorts)

Mỗi đoạn được chọn thành **một dự án riêng**, sửa độc lập. Chạy hoàn toàn offline.

```bash
agentcut moments index --words                      # một lần: lời, hình, tiếng của video nguồn
agentcut shorts suggest --min 15 --max 60           # các đoạn trọn câu, kèm nội dung và lý do đo được
agentcut shorts make --picks '[{"start":12.5,"end":47,"title":"Mở đầu"}]' -o ../shorts   # mỗi đoạn một project
agentcut ui ../shorts                               # mở, sửa, rồi xuất từng video
```

Trong `agentcut ui`: Media > Khoảnh khắc > **Tạo video ngắn** (gợi ý, đọc, nghe thử, chọn, sửa tiêu đề và thời gian, tạo, mở).

Giới hạn: xếp hạng là phỏng đoán từ số đo (tốc độ nói, khoảng lặng, chất lượng hình, câu mở đầu), không hiểu nội dung, nên hãy đọc lời của từng đoạn. Thời gian tính theo **tệp nguồn**, không áp dụng chỉnh sửa trên timeline. **Không xuất video nào**: bạn mở từng project rồi render. Khung hình chỉ bám theo chủ thể khi đã có sẵn `uv` và model khuôn mặt, nếu không thì đặt vừa trên nền mờ. Điểm đầu/cuối gợi ý được dời tới chỗ đổi cảnh nằm trong khoảng lặng bên cạnh; nếu chỗ đổi cảnh lấn vào phần có tiếng (tối đa 1/16 giây, ở video cắt tiếng và hình cùng lúc) thì cảnh báo nói chữ đầu hoặc chữ cuối có thể bị mất một phần; còn lọt cảnh khác thì có cảnh báo. Phụ đề lấy từ lời đã lưu và được đặt tránh khuôn mặt cùng nút của ứng dụng (ít chữ mỗi lượt hoặc chữ nhỏ hơn nếu cần); không có chỗ trống thì có cảnh báo. Chi tiết: `agentcut guide shorts`.

## Làm việc cùng người: `agentcut ui`

```bash
agentcut ui promo --port 4810    # mở http://127.0.0.1:4810/
```

Web UI chỉ nghe trên `127.0.0.1`: timeline, viewer, inspector, trình sửa keyframe, mở/tách/gộp compound, prepare, render. Mọi thao tác trên UI đi qua cùng API với kiểm tra revision, nên trang cũ nhận `conflict` thay vì ghi đè việc của agent; thay đổi do CLI/MCP ghi được server phát hiện và đẩy lên trang qua Server-Sent Events. Mô hình bảo mật của UI và các ranh giới tin cậy khác: [SECURITY_MODEL.md](SECURITY_MODEL.md).

Trên một thư mục chứa nhiều project, lệnh này mở dashboard, mỗi project mở ra có server riêng. Server không còn tab nào mở và không còn việc nào đang chạy trong 30 phút thì tự dừng; mở lại project từ dashboard sẽ có server mới ở địa chỉ mới (tab hay link cũ không dùng được nữa, cuộc trò chuyện với agent đang dở không còn).

## Vòng phản hồi từ agent (tự cải thiện)

Agent là người dùng chính, nên app có sẵn hai kênh để biết cần cải thiện gì:

1. **Agent chủ động ghi chú**: MCP `report_feedback` hoặc CLI `agentcut feedback add`. Dùng khi gặp lỗi, thiếu tính năng, phải làm vòng, thấy chậm, tài liệu khó hiểu, hay kết quả trông sai. Guide và hướng dẫn MCP đều nhắc agent làm việc này. Ghi chú trùng ý được **gộp và đếm**, nên càng nhiều agent gặp thì việc đó càng được đẩy lên đầu.
2. **Tự động ghi nhận** mọi lời gọi CLI/MCP:
   - lỗi theo mã;
   - **tên agent đoán sai** (ví dụ `fade_in` trong khi đúng là `fade`), từ đó gợi ý nên thêm alias;
   - batch bị từ chối và lý do;
   - lệnh chậm (p50/p95);
   - tốc độ render;
   - lỗi nội bộ.

```bash
agentcut feedback summary            # JSON: backlog xếp hạng + số liệu
agentcut feedback summary --md > IMPROVEMENTS.md   # báo cáo markdown cho dev/agent
agentcut feedback list               # các ghi chú đang mở
agentcut feedback resolve fb003      # đánh dấu đã xử lý
```

Dữ liệu chỉ lưu trên máy, tại `~/.agentcut/feedback`. Có thể đổi chỗ lưu bằng `AGENTCUT_HOME`. Đặt `AGENTCUT_TELEMETRY=0` để tắt phần tự động ghi nhận (ghi chú do agent viết vẫn hoạt động). Đường dẫn trong home được rút gọn thành `~`.

## Biến môi trường

| Biến | Ý nghĩa |
|---|---|
| `AGENTCUT_PROJECT` | Project mặc định khi không có `-p` |
| `AGENTCUT_AUTHOR` | Tên tác giả cho các lệnh CLI ghi lịch sử (thay cho `--author`) |
| `AGENTCUT_HOME` | Thư mục dữ liệu người dùng (mặc định `~/.agentcut`: feedback, cache font) |
| `AGENTCUT_TELEMETRY=0` | Tắt tự động ghi nhận lời gọi |
| `AGENTCUT_CACHE` | Thư mục cache model vision (mặc định `~/.cache/agentcut`) |
| `AGENTCUT_UV` | Đường dẫn tới `uv` |
| `AGENTCUT_PREVIEWS_MAX_MB` | Giới hạn thư mục `previews/` (mặc định 200; 0 = tắt) |
| `AGENTCUT_TTS_PROVIDER` | Provider TTS mặc định: `system`, `piper`, `openai` |
| `AGENTCUT_TTS_URL` / `AGENTCUT_TTS_KEY` / `AGENTCUT_TTS_MODEL` / `AGENTCUT_TTS_VOICE` | TTS HTTP tương thích OpenAI |
| `AGENTCUT_PIPER_MODEL` | Model `.onnx` cho piper |
| `AGENTCUT_WHISPER_MODEL` | Model `ggml-*.bin` cho whisper.cpp |
| `AGENTCUT_HWACCEL=0` | Tắt decode phần cứng VideoToolbox (macOS) |

## Hiệu năng

Đo trên Apple Silicon 10 core, video 1080×1920, 12s, 4 track, có transition, hiệu ứng, mask, chữ: lệnh edit (`apply`, `info`, `undo`) ~33 ms, ghép frame 1 luồng ~63 fps, render cả video (song song) 5.8 s (2× realtime).
Video template 7s (chữ có đổ bóng, 5 transition): ghép frame 116 fps, render 2.7 s. Preview qua MCP: một frame ~75 ms, contact sheet 12 ô ~0.6 s (JPEG).

Các tối ưu chính:
- Skia chỉ được nạp khi cần vẽ (lệnh edit không bao giờ nạp).
- Đọc frame từ FFmpeg có back-pressure và double-buffer, không copy thừa.
- Frame đục toàn màn hình đi đường tắt `putImageData`.
- Nền mờ dựng từ canvas tí hon. Grain và vignette được cache, không dùng blend mode chậm. Nội suy bilinear.
- Decode phần cứng VideoToolbox (macOS) chỉ bật cho nguồn ≥ 1440p (tốn ít hơn 2.6× CPU với 4K HEVC).
- Render chia đoạn chạy song song nhiều process rồi nối bằng concat không mã hoá lại.
- Âm thanh được mix song song với hình.
- Bước kiểm tra sau render (contact sheet, LUFS) chạy song song.
- Đổ bóng: hình bóng mờ độ phân giải thấp được cache (Skia blur bóng toàn khung mỗi frame tốn ~50 ms), hộp đục dùng bóng giải tích.
- Ảnh tĩnh và freeze frame: decode và upload lên canvas một lần.
- Các layer video/ảnh decode song song; contact sheet dùng nhiều renderer cùng lúc; preview là JPEG; kiểm tra font được memo.

Công cụ đo: `bun scripts/profile-frames.ts <project>`, `bun scripts/profile-layers.ts <project>`.

## Kiến trúc

Một project là một thư mục: `project.json` (timeline) + `media/`, `renders/`, `previews/`, `fonts/` và `.agentcut/` (lịch sử undo/redo, cache, file tạm).

```
src/
  model.ts       gom parse.ts, schema.ts (bảng field), layout.ts (resolve magnetic / attach_to / until_end / match_duration), validate.ts (path + hint)
  ops.ts         op chỉnh sửa (batch nguyên tử) · ops-edit.ts: tách tiếng, J/L-cut, slip/roll/slide
                 ops-compound.ts: compound clip · ops-audio.ts: add_sound_effect, enhance_voice, align_sound · sfx.ts: tổng hợp hiệu ứng âm thanh · soundbank.ts: thư mục âm thanh của người dùng (đo, tìm) · ops-vision.ts: reframe, xoá phông, track_to
  presets.ts     mẫu chữ, phụ đề, template · captions.ts: word timing, SRT/VTT · subtitles.ts: xuất .srt/.vtt, track phụ đề mềm
  project.ts     thư mục project, lưu atomic, revision, undo/redo, tóm tắt timeline · safe-write.ts: mọi lệnh ghi file
  render.ts      compositor Skia · effects.ts: hiệu ứng + mask · text.ts: layout chữ · anim.ts: easing/keyframe/transition
  color.ts       grade màu -> filter FFmpeg · safe-area.ts: vùng an toàn cho chữ
  media.ts       ffprobe + đọc frame từ FFmpeg (seek, speed, reverse, freeze, fit, filter, quản lý màu) · ffinput.ts
  encode.ts      encoder + render song song (segment-worker.ts) · audio.ts: mixer + loudness · audiofx.ts: denoise/EQ/compressor/pan/pitch
  analyze.ts     beat (FFT + DP), scene, silence, loudness, TTS hệ thống, whisper · tts.ts: piper + HTTP OpenAI
  inspect.ts     review (lint) + motion strip · inspect-audio.ts: audio_check · scopes.ts: waveform/vectorscope/histogram
  vision.ts      AI vision qua `uv run` (vision-py.ts: helper Python), tải model có sha256 · prepare.ts · cache.ts
  export.ts      FCPXML / OTIO
  fonts.ts       phân giải font + kiểm tra glyph · canvas.ts: nạp Skia lazy
  api.ts         lớp dùng chung · cli.ts: `agentcut` · mcp.ts: `agentcut-mcp` (46 tool) · jobs.ts: job nền
  ui.ts          `agentcut ui` (server local) · ui/: trang web (build thành ui/page.gen.ts bằng `bun run ui`; file sinh ra, không nằm trong git) · ui-defines.ts: các bảng của server mà trang dùng
  feedback.ts    ghi chú của agent + tự động ghi nhận + backlog xếp hạng
  docs.ts        nội dung `agentcut guide`; AGENTS.md sinh từ đây bằng `bun run docs`
```

`api.ts` dùng chung cho CLI và MCP, nên tính năng mới chỉ cần thêm một lần. Hướng dẫn cho người phát triển (thêm op, quy tắc hiệu năng, hợp đồng của CLI): [CLAUDE.md](CLAUDE.md).

## Phát triển và kiểm thử

Lệnh cài đặt, kiểm tra (`bun run check`, `bun run test`), build và biến môi trường của các hàng test tuỳ chọn: xem [CLAUDE.md](CLAUDE.md).
Các suite của `bun run test` và hệ điều hành mỗi suite chạy: `SUITES` trong `scripts/test.ts` (mặc định chỉ chạy các suite của hệ điều hành hiện tại).

- Cần `TMPDIR` riêng cho từng user (ví dụ `TMPDIR=$HOME/.tmp-agentcut bun run test`), vì helper vision từ chối cache trong thư mục tạm dùng chung.
- `ui-browser` cần macOS và `/usr/bin/sandbox-exec`; `realmedia` cần `say` của macOS. Trên Linux/Windows `bun run test` bỏ qua hai suite này.
- Test dùng `AGENTCUT_HOME` riêng, không đụng dữ liệu feedback thật.

```bash
# kiểm chứng file xuất bằng OpenTimelineIO + DTD FCPXML (tuỳ chọn):
AGENTCUT_OTIO_PY=/path/venv/bin/python AGENTCUT_FCPXML_DTD=/path/FCPXMLv1_10.dtd bun tests/export.ts
AGENTCUT_BIN=$PWD/dist/cli.js bun tests/smoke.ts    # test bản build cho Node
AGENTCUT_BIN=$PWD/bin/agentcut bun tests/smoke.ts   # test file binary
```

## Giấy phép

MIT.
