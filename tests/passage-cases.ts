// Labelled talks for the passages of a recording (src/passages.ts). All of it is made-up material written by hand, and the labels are the author's
// judgement: no recording, no engine output, no second labeller. [language, what lies under the voice, line]:
//   |0.6  a pause of 0.6 s ("|" alone: 0.5 s)   /  the end of a sentence in a line with no punctuation (not a sound)
// Words with no pause token between them follow each other with no gap to speak of. DEV and HELD were both written before the module they measure;
// HELD's first run is the one that counts, and it is recorded in tests/passage-rows.ts.
export type Bed = "clean" | "noise" | "loud_noise" | "music" | "loud_music";
export type PassageCase = [string, Bed, string];

export const DEV: PassageCase[] = [
  ["en", "clean", "Welcome back to the workshop. |0.7 Today we fix a wobbly chair. |0.9 It takes ten minutes. |1.4 First, turn it over."],
  ["vi", "clean", "Chào mừng các bạn đã quay lại. |0.8 Hôm nay mình sửa một cái ghế bị lung lay. |0.6 Việc này mất mười phút."],
  ["en", "noise", "The joint is loose here. |0.6 You can see the old glue, |0.3 dry and cracked. |1.1 We scrape it off. Then we sand."],
  ["vi", "noise", "Khớp nối chỗ này bị lỏng rồi. |0.9 Keo cũ đã khô, |0.25 nứt hết cả. |0.7 Mình cạo sạch đi. Sau đó chà nhám."],
  ["en", "music", "Glue goes on both faces. |0.8 Not too much. |0.5 Press them together |0.3 and hold. |1.6 Wait one hour."],
  ["vi", "music", "Bôi keo lên cả hai mặt. |0.6 Đừng bôi quá nhiều. |1.2 Ép chặt lại |0.3 rồi giữ yên. |0.8 Đợi một tiếng."],
  ["en", "clean", "so the first thing you want |0.3 is a clamp / |0.9 if you have no clamp use a belt / |0.7 it works fine / |1.3 people forget this"],
  ["vi", "clean", "cái đầu tiên bạn cần |0.3 là một cái kẹp / |0.8 không có kẹp thì dùng dây nịt / |0.6 vẫn ổn như thường / |1.5 nhiều người hay quên"],
  ["en", "noise", "now we check the legs / |0.6 one is shorter than the others / |0.2 by about two millimetres / |1.0 a felt pad solves it"],
  ["vi", "loud_noise", "giờ kiểm tra bốn chân ghế / |0.9 có một chân ngắn hơn / |0.6 chừng hai ly / |1.1 dán miếng nỉ vào là xong"],
  ["en", "loud_music", "That is the whole repair. |0.9 The chair is solid again. |1.0 Thanks for watching."],
  ["vi", "loud_music", "Vậy là sửa xong rồi đó. |0.8 Ghế đã chắc trở lại. |1.1 Cảm ơn các bạn đã xem."],
];

export const HELD: PassageCase[] = [
  ["en", "clean", "I started baking bread last winter. |0.8 My first loaf was a brick. |1.2 The second one was worse. |0.6 Then I bought a scale."],
  ["vi", "clean", "Mình bắt đầu làm bánh mì từ mùa đông năm ngoái. |0.7 Ổ đầu tiên cứng như đá. |1.0 Ổ thứ hai còn tệ hơn. |0.9 Rồi mình mua cái cân."],
  ["en", "clean", "Flour, water, salt, |0.3 and time. |0.9 That is all there is to it. Really. |1.3 The rest is practice."],
  ["vi", "clean", "Bột, |0.3 nước, |0.3 muối, |0.3 và thời gian. |0.8 Chỉ vậy thôi. Thật đấy. |1.4 Còn lại là tập cho quen."],
  ["en", "noise", "Mix it until no dry flour is left. |0.7 Cover the bowl |0.4 and leave it alone. |1.5 Do not knead yet. |0.6 Come back in an hour."],
  ["vi", "noise", "Trộn đến khi hết bột khô. |0.9 Đậy tô lại |0.4 rồi để yên đó. |1.1 Khoan hãy nhào. |0.6 Một tiếng sau quay lại."],
  ["en", "loud_noise", "The dough should feel soft. |0.8 If it tears, |0.3 give it more time. |1.0 If it flows, |0.3 use less water next week."],
  ["vi", "loud_noise", "Sờ vào bột phải thấy mềm. |0.6 Nếu bị rách |0.3 thì để thêm một lát. |1.2 Nếu chảy ra |0.3 thì lần sau bớt nước."],
  ["en", "music", "Fold it four times. |0.9 Turn the bowl after each fold. |0.5 You will feel it tighten. |1.6 That is the gluten working."],
  ["vi", "music", "Gấp bột bốn lần. |0.8 Mỗi lần gấp thì xoay tô một chút. |0.6 Bạn sẽ thấy nó săn lại. |1.3 Đó là gluten đang làm việc."],
  ["en", "clean", "my oven only reaches two hundred and twenty / |0.7 so I use a heavy pot / |0.9 it keeps the steam in / |1.2 the crust comes out thin and loud"],
  ["vi", "clean", "lò nhà mình chỉ lên được hai trăm hai mươi độ / |0.8 nên mình dùng cái nồi gang / |0.6 nó giữ hơi nước lại / |1.1 vỏ bánh ra mỏng và giòn rụm"],
  ["en", "noise", "score the top with a sharp blade / |0.6 one quick cut / |0.3 do not saw at it / |1.0 then straight into the pot"],
  ["vi", "noise", "rạch mặt bánh bằng dao thật bén / |0.7 một đường dứt khoát / |0.2 đừng cứa qua cứa lại / |0.9 rồi bỏ thẳng vào nồi"],
  ["en", "music", "bake with the lid on for twenty minutes / |1.1 take the lid off / |0.6 and give it fifteen more / |1.4 do not cut it while it is hot"],
  ["vi", "music", "đậy nắp nướng hai mươi phút / |1.0 mở nắp ra / |0.6 nướng thêm mười lăm phút nữa / |1.5 đừng cắt lúc còn nóng"],
  ["en", "loud_music", "Some people add honey. |0.7 I never do. |0.9 Try it both ways and decide."],
  ["vi", "loud_music", "Có người cho thêm mật ong. |0.8 Mình thì không. |1.0 Bạn cứ thử cả hai rồi tự chọn."],
  ["en", "clean", "This is the part nobody tells you. The bread will not look like the photos. |0.6 Eat it anyway. |1.2 Next week it gets better."],
  ["vi", "clean", "Đây là chỗ không ai nói cho bạn biết. Bánh sẽ không đẹp như trong hình. |0.7 Cứ ăn đi. |1.1 Tuần sau sẽ khá hơn."],
];
