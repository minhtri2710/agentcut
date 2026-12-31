// Labelled transcripts with their pauses for the rough cut (src/rough-cut.ts). All of it is made-up material written by hand, and the labels are the
// author's judgement: no recording, no engine output, no second labeller. [language, line, why]:
//   |0.3  a pause of 0.3 s that stays ("|" alone: 0.5 s)      !2.4  a pause of 2.4 s that should be shortened
//   [um]  a filler that should be cut                          (um)  a filler run into its neighbour: heard, not to be cut
//   {...} the words of a take that should go
// DEV and HELD were both written before the module they measure. HELD's first run is the one that counts; it is recorded in tests/rough-rows.ts.
export type RoughCase = [string, string, string];

export const DEV: RoughCase[] = [
  // ---- fillers
  ["en", "So today |0.3 [um] |0.3 we look at three lenses.", "filler between short pauses"],
  ["vi", "Hôm nay mình |0.3 [ờm] |0.4 giới thiệu cái máy này.", "filler between short pauses"],
  ["en", "The first one |0.6 [uh] |0.7 is the cheapest.", "filler whose two pauses together are long"],
  ["vi", "Cái này |0.7 [ừm] |0.6 rất dễ dùng.", "filler whose two pauses together are long"],
  ["en", "It weighs |0.3 [um] |0.2 [uh] |0.3 two hundred grams.", "two fillers in a row"],
  ["en", "And (um) the battery is fine.", "filler run into both neighbours"],
  ["vi", "Pin thì (ờ) dùng được lâu.", "filler run into both neighbours"],
  ["en", "[um] |0.4 Hello everyone, |0.5 welcome back.", "filler first"],
  // ---- long silences
  ["en", "Let me show you. !2.6 Here is the back side.", "dead air"],
  ["vi", "Mình mở hộp ra đây. !3.2 Bên trong có dây sạc.", "dead air"],
  ["en", "!2.0 Welcome to the channel.", "silence before the first word"],
  ["vi", "Cảm ơn các bạn. !2.5", "silence after the last word"],
  ["en", "First step. !1.6 Second step. !4.0 Third step.", "two silences"],
  ["vi", "Đổ nước vào, |0.8 đợi một chút, |0.9 rồi khuấy đều.", "ordinary pauses stay"],
  ["en", "Open the lid, |0.4 pour the water, |0.7 and press start.", "ordinary pauses stay"],
  // ---- takes
  ["en", "{Today we are going to,} |0.6 today we are going to talk about coffee.", "restart"],
  ["vi", "{Hôm nay chúng ta sẽ,} |0.7 hôm nay chúng ta sẽ nói về cà phê phin.", "restart"],
  ["en", "{This battery lasts for two full days.} |0.8 This battery lasts for two full days.", "said twice"],
  ["vi", "{Giá của nó là hai trăm, |0.4 à nhầm,} |0.4 giá của nó là ba trăm nghìn.", "corrected with a cue"],
  // ---- kinds together
  ["en", "{So the [um] first thing} |0.6 so the first thing you need is a clean lens.", "filler run inside a take that goes"],
  ["en", "{What we |0.3 [um] |0.3 want to show} |0.6 what we want to show is the hinge.", "filler between pauses inside a take"],
  ["vi", "{Sản phẩm này có} !2.4 sản phẩm này có pin dùng hai ngày.", "long pause after a take"],
  ["en", "Right. !2.0 {The camera is on} |0.5 the camera is on the left side.", "long pause before a take"],
  ["en", "Look here. !1.8 [uh] !1.8 This is the port.", "filler between two long pauses"],
  ["vi", "Đầu tiên là vỏ máy. !2.2 [ờ] |0.3 Sau đó là màn hình.", "filler after a long pause"],
  ["en", "{We open at nine,} !1.7 we open at nine every day. !2.0 Come early.", "long pauses around and after a take"],
  ["vi", "{Đăng ký kênh để xem thêm.} |0.5 Đăng ký kênh để xem thêm nhé. !2.0 [ừm] |0.4 Tạm biệt.", "all three kinds"],
  // ---- nothing to cut: rhetoric and dramatic pauses
  ["en", "No no no, |0.3 that is not it.", "emphasis"],
  ["vi", "Trời hôm nay rất rất đẹp.", "emphasis"],
  ["en", "We will not stop. |0.7 We will not slow down. |0.7 We will not give up.", "rhetorical repetition"],
  ["vi", "Một cái cho mẹ, |0.4 một cái cho bố, |0.4 một cái cho em.", "list"],
  ["en", "And the winner is |1.4 you.", "dramatic pause"],
  ["vi", "Và người chiến thắng là |1.3 chính bạn.", "dramatic pause"],
  ["en", "Buy it now. |0.5 Buy it now.", "short call twice"],
  ["en", "He said that that was fine.", "doubled word"],
  ["vi", "Cứ đi từ từ từ từ thôi.", "reduplication"],
];

export const HELD: RoughCase[] = [
  // ---- fillers
  ["en", "The screen |0.4 [um] |0.3 folds all the way back.", "filler between short pauses"],
  ["vi", "Mình thấy |0.2 [ờ] |0.3 màu này đẹp nhất.", "filler between short pauses"],
  ["en", "You can |0.8 [uhm] |0.5 take it anywhere.", "filler whose pauses together are long"],
  ["vi", "Nó chạy |0.6 [ờm] |0.6 êm hơn máy cũ.", "filler whose pauses together are long"],
  ["en", "Then we |0.3 [hmm] |0.3 [um] |0.4 check the seal.", "two fillers in a row"],
  ["vi", "Cái quai (ừm) làm bằng da.", "filler run into both neighbours"],
  ["en", "That is all |0.4 (uh) for today.", "filler run into the next word"],
  ["vi", "Chào các bạn. |0.5 [ừm] |0.5 Mình quay lại rồi.", "filler between sentences"],
  // ---- long silences
  ["en", "I will pour it slowly. !3.5 There, that is enough.", "dead air"],
  ["vi", "Bây giờ mình cắm điện. !2.1 Đèn đã sáng.", "dead air"],
  ["vi", "!1.8 Xin chào cả nhà.", "silence before the first word"],
  ["en", "See you next week. !4.2", "silence after the last word"],
  ["vi", "Bước một. !1.5 Bước hai. !2.9 Bước ba.", "two silences"],
  ["en", "It is small, |0.6 it is light, |0.9 and it is quiet.", "ordinary pauses stay"],
  ["vi", "Rửa rau sạch, |0.5 để ráo nước, |0.8 rồi cắt nhỏ.", "ordinary pauses stay"],
  // ---- takes
  ["en", "{The reason we built this,} |0.6 the reason we built this is simple.", "restart"],
  ["vi", "{Nếu bạn đang tìm một,} |0.7 nếu bạn đang tìm một chiếc tai nghe rẻ, |0.4 xem cái này.", "restart"],
  ["vi", "{Giao hàng miễn phí trên toàn quốc.} |0.9 Giao hàng miễn phí trên toàn quốc.", "said twice"],
  ["en", "{It costs five dollars, |0.3 no wait,} |0.3 it costs nine dollars.", "corrected with a cue"],
  ["en", "{Step one is,} |0.5 {step one is to,} |0.5 step one is to unplug it.", "three takes"],
  // ---- kinds together
  ["en", "{If you [uh] want to} |0.7 if you want to save time, do this.", "filler run inside a take that goes"],
  ["vi", "{Quán này |0.3 [ờ] |0.3 nằm ở cuối,} |0.6 quán này nằm ở cuối con hẻm.", "filler between pauses inside a take"],
  ["en", "{Remember to charge it} !3.0 remember to charge it before you go.", "long pause after a take"],
  ["vi", "Được rồi. !2.3 {Bây giờ mình mở} |0.6 bây giờ mình mở hộp ra xem.", "long pause before a take"],
  ["vi", "Xem chỗ này. !2.0 [ừm] !1.5 Đây là cổng sạc.", "filler between two long pauses"],
  ["en", "The lid is glass. !1.9 [um] |0.3 The base is steel.", "filler after a long pause"],
  ["vi", "{Cho một muỗng đường, |0.4 à quên,} !1.6 cho một muỗng muối. !2.2 Khuấy lên.", "long pauses around a take"],
  ["en", "{Please leave a comment below.} |0.6 Please leave a comment below. !2.4 [um] |0.3 Bye.", "all three kinds"],
  // ---- nothing to cut
  ["en", "This is really really important.", "emphasis"],
  ["vi", "Không không, |0.3 ý mình không phải vậy.", "emphasis"],
  ["vi", "Chúng ta học. |0.8 Chúng ta làm. |0.8 Chúng ta lớn lên.", "rhetorical repetition"],
  ["en", "I wake up at six. |0.6 I wake up hungry.", "parallel sentences"],
  ["en", "He opened the box and found |1.5 nothing.", "dramatic pause"],
  ["vi", "Đoán xem giá bao nhiêu? |1.6 Chỉ chín mươi nghìn.", "dramatic pause"],
  ["vi", "Một hai ba dô. |0.6 Cả nhà cùng vui. |0.6 Một hai ba dô.", "refrain"],
  ["en", "She had had enough.", "doubled word"],
  ["vi", "Sương mù mờ mờ ảo ảo.", "reduplication"],
];
