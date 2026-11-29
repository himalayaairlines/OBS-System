"""7.19: the chat assistant on the passenger QR menu (CSS, HTML and script).

Joined into the menu page by menu_page.render_menu. The built-in assistant
runs entirely in the page, so it answers instantly, costs nothing and works
from the offline onboard package too. When the administrator has set a free
AI key, each message is first sent to /menu/chat; if that fails for any
reason the built-in assistant answers instead.

Everything it recommends comes from the menu data in the page (the live menu
when served by OBS), so adding or removing a product changes its answers at
once.
"""

CHAT_CSS = r"""
.kc-fab{position:fixed;right:16px;bottom:max(18px,env(safe-area-inset-bottom));z-index:12;display:flex;align-items:center;gap:8px;border:0;border-radius:999px;padding:12px 18px 12px 14px;background:linear-gradient(135deg,#2E6B3E,#1F5230);color:#fff;font-family:inherit;font-weight:800;font-size:15px;line-height:1;box-shadow:0 10px 26px rgba(31,82,48,.38),0 2px 6px rgba(0,0,0,.12);cursor:pointer;animation:kcIn .5s ease-out both}
.kc-fab svg{width:22px;height:22px}
.kc-fab .dot{width:9px;height:9px;border-radius:5px;background:#7BE3A8;box-shadow:0 0 0 3px rgba(123,227,168,.25)}
.kc-fab.pulse{animation:kcIn .5s ease-out both,kcPulse 2.2s ease-in-out 1s 3}
@keyframes kcIn{from{transform:translateY(24px);opacity:0}to{transform:none;opacity:1}}
@keyframes kcPulse{0%,100%{box-shadow:0 10px 26px rgba(31,82,48,.38),0 0 0 0 rgba(46,107,62,.45)}50%{box-shadow:0 10px 26px rgba(31,82,48,.38),0 0 0 12px rgba(46,107,62,0)}}
.kc{position:fixed;z-index:15;right:16px;bottom:16px;width:min(420px,calc(100vw - 32px));height:min(680px,calc(100vh - 32px));background:var(--paper);border-radius:22px;box-shadow:0 24px 60px rgba(20,24,16,.35);display:none;flex-direction:column;overflow:hidden;border:1px solid var(--line)}
.kc.open{display:flex;animation:kcIn .25s ease-out both}
@media (max-width:600px){.kc{inset:0;width:100%;height:100%;border-radius:0;border:0}}
.kc-h{display:flex;align-items:center;gap:10px;padding:12px 12px 12px 14px;padding-top:max(12px,env(safe-area-inset-top));background:linear-gradient(135deg,#1F5230,#2E6B3E);color:#fff}
.kc-av{width:40px;height:40px;border-radius:20px;background:#fff;display:flex;align-items:center;justify-content:center;flex:none;overflow:hidden}
.kc-av img{width:32px;height:32px;object-fit:contain}
.kc-av b{color:#D62E2E;font-size:14px}
.kc-h .t{flex:1;min-width:0}
.kc-h .t b{display:block;font-size:16px}
.kc-h .t span{font-size:12px;opacity:.85;display:flex;align-items:center;gap:6px}
.kc-h .t span i{width:7px;height:7px;border-radius:4px;background:#7BE3A8;display:inline-block}
.kc-h button{border:0;background:rgba(255,255,255,.16);color:#fff;width:38px;height:38px;border-radius:19px;font-size:22px;line-height:1;cursor:pointer;flex:none}
.kc-pay{display:flex;gap:8px;align-items:flex-start;padding:8px 14px;background:#FFF4DC;border-bottom:1px solid #F0DDB0;color:#6B4E12;font-size:12.5px;line-height:1.35}
.kc-pay b{color:#8F6A1C}
.kc-m>*{flex-shrink:0}
.kc-m{flex:1;min-height:0;overflow-y:auto;padding:14px 12px 6px;display:flex;flex-direction:column;gap:10px;scroll-behavior:smooth}
.kc-b{max-width:86%;padding:10px 13px;border-radius:18px;font-size:14.5px;line-height:1.45;white-space:pre-wrap;word-wrap:break-word;animation:kcIn .2s ease-out both}
.kc-b.bot{align-self:flex-start;background:#fff;border:1px solid var(--line);border-bottom-left-radius:6px;color:var(--ink)}
.kc-b.me{align-self:flex-end;background:var(--green);color:#fff;border-bottom-right-radius:6px}
.kc-cards{align-self:stretch;display:flex;gap:8px;overflow-x:auto;padding:2px 2px 6px;scroll-snap-type:x mandatory}
.kc-card{flex:none;width:150px;scroll-snap-align:start;border:1px solid var(--line);background:#fff;border-radius:14px;overflow:hidden;text-align:left;padding:0;cursor:pointer;font:inherit}
.kc-card .im{height:96px;background:#F3EDDD;display:flex;align-items:center;justify-content:center}
.kc-card .im img{width:100%;height:100%;object-fit:cover}
.kc-card .tx{padding:8px 9px 10px}
.kc-card .n{font-size:13px;font-weight:700;color:var(--green);line-height:1.25;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.kc-card .p{font-size:13.5px;font-weight:800;color:var(--gold);margin-top:4px}
.kc-typing{align-self:flex-start;background:#fff;border:1px solid var(--line);border-radius:18px;padding:12px 14px;display:flex;gap:4px}
.kc-typing i{width:7px;height:7px;border-radius:4px;background:#9AA294;animation:kcDot 1s infinite}
.kc-typing i:nth-child(2){animation-delay:.15s}.kc-typing i:nth-child(3){animation-delay:.3s}
@keyframes kcDot{0%,60%,100%{transform:none;opacity:.5}30%{transform:translateY(-4px);opacity:1}}
.kc-chips{display:flex;gap:6px;overflow-x:auto;padding:6px 12px 8px;scrollbar-width:none}
.kc-chips::-webkit-scrollbar{display:none}
.kc-chips button{flex:none;border:1px solid #CFE0CF;background:#F1F7EF;color:var(--green);font-family:inherit;font-weight:600;font-size:13px;line-height:1;padding:9px 12px;border-radius:999px;cursor:pointer;white-space:nowrap}
.kc-f{display:flex;gap:8px;align-items:flex-end;padding:8px 12px 10px;padding-bottom:max(10px,env(safe-area-inset-bottom));border-top:1px solid var(--line);background:var(--paper)}
.kc-f textarea{flex:1;resize:none;border:1px solid var(--line);border-radius:20px;padding:11px 14px;font-family:inherit;font-weight:400;font-size:15px;line-height:1.35;max-height:110px;background:#fff;color:var(--ink);outline:none}
.kc-f textarea:focus{border-color:var(--green)}
.kc-f .go{width:44px;height:44px;border-radius:22px;border:0;background:var(--green);color:#fff;cursor:pointer;flex:none;display:flex;align-items:center;justify-content:center}
.kc-f .go:disabled{opacity:.45}
.kc-f .go svg{width:20px;height:20px}
.kc-fb{align-self:stretch;background:#fff;border:1px solid var(--line);border-radius:16px;padding:14px}
.kc-fb h4{margin:0 0 4px;color:var(--green);font-size:16px}
.kc-fb p{margin:0 0 10px;color:var(--muted);font-size:12.5px}
.kc-fb .stars{display:flex;gap:4px;margin-bottom:10px}
.kc-fb .stars button{border:0;background:none;font-size:28px;line-height:1;color:#D9D2BF;cursor:pointer;padding:2px}
.kc-fb .stars button.on{color:#E0A422}
.kc-fb textarea,.kc-fb input{width:100%;border:1px solid var(--line);border-radius:10px;padding:10px 11px;font-family:inherit;font-weight:400;font-size:14px;line-height:1.35;margin-bottom:8px;background:var(--paper);color:var(--ink);outline:none}
.kc-fb textarea:focus,.kc-fb input:focus{border-color:var(--green)}
.kc-fb .row3{display:flex;gap:6px;flex-wrap:wrap}
.kc-fb .row3 input{flex:1;min-width:110px}
.kc-fb .send{width:100%;border:0;background:var(--green);color:#fff;font-family:inherit;font-weight:700;font-size:15px;line-height:1;padding:12px;border-radius:999px;cursor:pointer;margin-top:4px}
.kc-fb small{display:block;color:var(--muted);font-size:11.5px;margin:-2px 0 8px}
.kc-fbl{border:0;background:none;color:var(--muted);font-family:inherit;font-weight:600;font-size:12.5px;line-height:1;text-decoration:underline;cursor:pointer;padding:0 14px 6px;align-self:center}
"""

CHAT_HTML = r"""
<button class="kc-fab" id="kcFab" aria-label="Chat"><span class="dot"></span><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/><path d="M8.5 11h.01M12 11h.01M15.5 11h.01"/></svg><span id="kcFabL"></span></button>
<section class="kc" id="kc" role="dialog" aria-modal="false" aria-labelledby="kcName">
  <div class="kc-h"><div class="kc-av" id="kcAv"></div><div class="t"><b id="kcName"></b><span><i></i><span id="kcSub"></span></span></div><button id="kcX" aria-label="Close">×</button></div>
  <div class="kc-pay" id="kcPay"></div>
  <div class="kc-m" id="kcM" aria-live="polite"></div>
  <div class="kc-chips" id="kcC"></div>
  <button class="kc-fbl" id="kcFbl"></button>
  <form class="kc-f" id="kcF"><textarea id="kcI" rows="1" maxlength="500"></textarea><button class="go" id="kcGo" type="submit" aria-label="Send"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg></button></form>
</section>
"""

# Runs inside the menu page's script, so it shares D, lang, esc, t, price,
# byId, open() and detail() with it.
CHAT_JS = r"""
var CH=D.chat||{enabled:true,ai:false,bot_name:"Koseli assistant",destinations:["Dubai","Doha","Kuala Lumpur","Riyadh","Dammam","Jeddah","Kathmandu"],contact:"customercare@himalaya-airlines.com"};
var CHAT_URL="__CHAT__", FB_URL="__FEEDBACK__", MAIL=CH.contact||"customercare@himalaya-airlines.com";
var KT={
 en:{fab:"Ask me",sub:"Himalaya Airlines · here to help",ph:"Type your message…",
  pay:"<b>Payment:</b> on board we accept <b>cash only</b> — online or card payment is not possible during the flight. You can pay online at the check-in / sales counter.",
  hello:"Namaste and welcome aboard Himalaya Airlines! 🙏\nI'm {bot}. I can suggest snacks, drinks and gifts from today's Koseli menu, tell you prices, and share a few tips for your trip.",
  askDest:"Where are you flying today?",destOther:"Somewhere else",
  helloBack:"Namaste! 😊 Lovely to hear from you. What can I get you — something to drink, a snack, or a gift?",
  welcome:"It's my pleasure! Is there anything else I can help you with?",
  bye:"Thank you for flying with Himalaya Airlines! It was a pleasure to help you. 🙏\nA small reminder: on board we accept cash only; online payment is possible at the check-in / sales counter.\nWishing you a wonderful journey{dest}!",
  payInfo:"Happy to explain! 💵 During the flight we accept cash only — online, card or QR payment is not possible while flying. If you prefer to pay online, you can do so at the check-in / sales counter before your flight. Our cabin crew will be glad to help.",
  contact:"That's a great question, but I'm only able to help with our Koseli menu and travel tips here. For more information, please contact us at "+MAIL+" — our team will be happy to help.",
  sorry:"I'm truly sorry to hear that. Thank you for telling us — your experience matters to us. Please share it in the feedback form below, and our cabin crew are also here to help you right away. You can also write to "+MAIL+".",
  fbOpen:"We'd love to hear from you! 💚 Your feedback helps us serve you better.",
  fbTitle:"Your feedback",fbP:"Name, phone and PNR are optional — only if you'd like us to get back to you.",
  fbMsg:"Tell us about your experience…",fbName:"Name (optional)",fbPhone:"Phone (optional)",fbPnr:"PNR (optional)",fbSend:"Send feedback",fbLink:"Give feedback",
  fbThanks:"Thank you so much for your feedback! 🙏 We truly appreciate it.",fbFail:"Sorry, the feedback could not be sent right now. Please write to us at "+MAIL+" or tell our cabin crew.",fbNeed:"Please choose a rating or write a few words.",
  recIntro:"Here are my top picks for you:",recBest:"Passengers love these — my recommendations:",recCheap:"Great value picks:",
  pair:"It goes nicely with:",about:"{name} is {price}.",paySmall:"(Cash on board, or pay online at the check-in / sales counter.)",
  notFound:"I'm sorry, we don't have that on today's menu. Here is what I can offer instead:",
  menu:"Today's Koseli menu has {n} items in: {secs}. Tap a topic below, or tell me what you feel like!",
  empty:"Our menu is being updated right now. Please ask our cabin crew — they'll be happy to help!",
  howAreYou:"I'm doing great, thank you for asking! 😊 How is your journey so far? If you'd like something to enjoy on board, I'm here to help.",
  whoAmI:"I'm {bot}, the Koseli menu assistant of Himalaya Airlines. I can recommend snacks, drinks and gifts, tell you prices and share travel tips.",
  nervous:"You're in very safe hands — our crew are trained to make your journey comfortable. Take slow, deep breaths, and maybe a warm drink or a light snack can help you relax. The cabin crew are always there if you need anything. 💚",
  bored:"Let me help! A good snack and drink make any flight better — and our souvenirs make lovely gifts for family. Shall I suggest a few?",
  fallback:"I'd love to help! I can recommend drinks, snacks and gifts, tell you prices, or share tips about your destination. For anything else, please contact us at "+MAIL+".",
  dest:"Wonderful — {d}! ✈️",destGift:"Taking something home or a gift for someone? These are favourites:",
  chips:{recommend:"Recommend something",drinks:"Drinks",snacks:"Snacks",gifts:"Gifts & souvenirs",offers:"Offers & combos",pay:"How do I pay?",dest:"About my destination",bye:"Goodbye",feedback:"Give feedback",menu:"Show the menu"},
  resp:"please enjoy responsibly 🙂"},
 ne:{fab:"सोध्नुहोस्",sub:"हिमालय एयरलाइन्स · सहयोगका लागि",ph:"सन्देश लेख्नुहोस्…",
  pay:"<b>भुक्तानी:</b> उडानमा <b>नगद मात्र</b> लिइन्छ — उडानको बेला अनलाइन वा कार्ड भुक्तानी हुँदैन। अनलाइन भुक्तानी चेक-इन / बिक्री काउन्टरमा गर्न सकिन्छ।",
  hello:"नमस्ते, हिमालय एयरलाइन्समा हार्दिक स्वागत छ! 🙏\nम {bot} हुँ। आजको कोसेली मेनुबाट खाजा, पेय र उपहार सुझाउन, मूल्य बताउन र यात्राका केही सुझाव दिन सक्छु।",
  askDest:"आज कहाँ उड्दै हुनुहुन्छ?",destOther:"अन्य ठाउँ",
  helloBack:"नमस्ते! 😊 के सेवा गरूँ — पेय, खाजा वा उपहार?",
  welcome:"मेरो खुसी! अरू केही सहयोग चाहिन्छ?",
  bye:"हिमालय एयरलाइन्ससँग यात्रा गर्नुभएकोमा धन्यवाद! तपाईंलाई सहयोग गर्न पाउँदा खुसी लाग्यो। 🙏\nसम्झना: उडानमा नगद मात्र लिइन्छ; अनलाइन भुक्तानी चेक-इन / बिक्री काउन्टरमा गर्न सकिन्छ।\nतपाईंको{dest} यात्रा शुभ रहोस्!",
  payInfo:"उडानको बेला नगद मात्र लिइन्छ — अनलाइन, कार्ड वा QR भुक्तानी उडानमा सम्भव छैन। अनलाइन भुक्तानी गर्न चाहनुहुन्छ भने उडानअघि चेक-इन / बिक्री काउन्टरमा गर्न सक्नुहुन्छ। केबिन क्रु सहयोग गर्न तयार छन्।",
  contact:"राम्रो प्रश्न! तर यहाँ म कोसेली मेनु र यात्रा सुझावमा मात्र सहयोग गर्न सक्छु। थप जानकारीका लागि कृपया "+MAIL+" मा सम्पर्क गर्नुहोस्।",
  sorry:"यसका लागि साँच्चै क्षमा चाहन्छु। बताइदिनुभएकोमा धन्यवाद। कृपया तलको प्रतिक्रिया फारममा लेख्नुहोस्; केबिन क्रु पनि तुरुन्त सहयोग गर्न तयार छन्। "+MAIL+" मा पनि लेख्न सक्नुहुन्छ।",
  fbOpen:"तपाईंको प्रतिक्रिया हाम्रो लागि महत्त्वपूर्ण छ! 💚",
  fbTitle:"तपाईंको प्रतिक्रिया",fbP:"नाम, फोन र PNR ऐच्छिक हुन् — हामीले सम्पर्क गरोस् भन्ने चाहनुहुन्छ भने मात्र।",
  fbMsg:"आफ्नो अनुभव लेख्नुहोस्…",fbName:"नाम (ऐच्छिक)",fbPhone:"फोन (ऐच्छिक)",fbPnr:"PNR (ऐच्छिक)",fbSend:"पठाउनुहोस्",fbLink:"प्रतिक्रिया दिनुहोस्",
  fbThanks:"प्रतिक्रियाका लागि धेरै धन्यवाद! 🙏",fbFail:"माफ गर्नुहोस्, अहिले पठाउन सकिएन। कृपया "+MAIL+" मा लेख्नुहोस् वा केबिन क्रुलाई भन्नुहोस्।",fbNeed:"कृपया रेटिङ छान्नुहोस् वा केही शब्द लेख्नुहोस्।",
  recIntro:"तपाईंका लागि मेरा सुझाव:",recBest:"यात्रुहरूलाई मन पर्ने — मेरो सुझाव:",recCheap:"सस्तो र राम्रो:",
  pair:"यससँग मिल्ने:",about:"{name} को मूल्य {price} हो।",paySmall:"(उडानमा नगद, वा चेक-इन / बिक्री काउन्टरमा अनलाइन।)",
  notFound:"माफ गर्नुहोस्, त्यो आजको मेनुमा छैन। यसको सट्टा यी छन्:",
  menu:"आजको कोसेली मेनुमा {n} वटा सामान छन्: {secs}। तलबाट छान्नुहोस् वा के मन लाग्यो भन्नुहोस्!",
  empty:"मेनु अद्यावधिक हुँदैछ। कृपया केबिन क्रुलाई सोध्नुहोस्।",
  howAreYou:"म ठिक छु, सोध्नुभएकोमा धन्यवाद! 😊 यात्रा कस्तो छ? केही चाहियो भने म छु।",
  whoAmI:"म {bot}, हिमालय एयरलाइन्सको कोसेली मेनु सहायक हुँ। खाजा, पेय, उपहार सुझाउन, मूल्य बताउन र यात्रा सुझाव दिन सक्छु।",
  nervous:"तपाईं सुरक्षित हातमा हुनुहुन्छ — हाम्रा क्रु तपाईंको यात्रा सहज बनाउन तालिमप्राप्त छन्। बिस्तारै गहिरो सास लिनुहोस्; तातो पेय वा हल्का खाजाले आराम दिन सक्छ। 💚",
  bored:"म सहयोग गर्छु! राम्रो खाजा र पेयले यात्रा रमाइलो बनाउँछ — परिवारका लागि उपहार पनि छन्। केही सुझाऊँ?",
  fallback:"म पेय, खाजा, उपहार सुझाउन, मूल्य बताउन वा गन्तव्यबारे सुझाव दिन सक्छु। अरू कुराका लागि कृपया "+MAIL+" मा सम्पर्क गर्नुहोस्।",
  dest:"वाह — {d}! ✈️",destGift:"घर लैजान वा कसैलाई उपहार? यी लोकप्रिय छन्:",
  chips:{recommend:"केही सुझाउनुहोस्",drinks:"पेय",snacks:"खाजा",gifts:"उपहार",offers:"अफर र कम्बो",pay:"भुक्तानी कसरी?",dest:"मेरो गन्तव्य",bye:"बिदा",feedback:"प्रतिक्रिया",menu:"मेनु हेर्नुहोस्"},
  resp:"जिम्मेवारीपूर्वक आनन्द लिनुहोस् 🙂"},
 zh:{fab:"问我",sub:"喜马拉雅航空 · 为您服务",ph:"输入消息…",
  pay:"<b>付款：</b>机上<b>仅收现金</b>，飞行中无法在线或刷卡支付。您可以在值机 / 销售柜台在线支付。",
  hello:"Namaste！欢迎乘坐喜马拉雅航空！🙏\n我是{bot}。我可以为您推荐今日 Koseli 菜单上的小吃、饮品和礼品，告诉您价格，并分享旅行小贴士。",
  askDest:"您今天飞往哪里？",destOther:"其他地方",
  helloBack:"您好！😊 想来点什么——饮品、小吃还是礼品？",welcome:"不客气！还有什么可以帮您？",
  bye:"感谢您乘坐喜马拉雅航空！很高兴为您服务。🙏\n温馨提示：机上仅收现金；可在值机 / 销售柜台在线支付。\n祝您旅途愉快{dest}！",
  payInfo:"飞行中仅收现金，无法在线、刷卡或扫码支付。如需在线支付，请在登机前于值机 / 销售柜台办理。乘务员很乐意为您服务。",
  contact:"这个问题我在这里无法解答，我只能协助 Koseli 菜单和旅行小贴士。更多信息请联系 "+MAIL+"。",
  sorry:"非常抱歉给您带来不便，感谢您告诉我们。请在下方反馈表中留言，乘务员也会立即为您提供帮助。也可发送邮件至 "+MAIL+"。",
  fbOpen:"非常期待您的反馈！💚",fbTitle:"您的反馈",fbP:"姓名、电话和 PNR 均为选填。",
  fbMsg:"请分享您的体验…",fbName:"姓名（选填）",fbPhone:"电话（选填）",fbPnr:"PNR（选填）",fbSend:"提交反馈",fbLink:"提交反馈",
  fbThanks:"非常感谢您的反馈！🙏",fbFail:"抱歉，暂时无法提交。请发送邮件至 "+MAIL+" 或告知乘务员。",fbNeed:"请选择评分或写几句话。",
  recIntro:"为您推荐：",recBest:"乘客最爱——我的推荐：",recCheap:"超值之选：",
  pair:"搭配推荐：",about:"{name} 价格为 {price}。",paySmall:"（机上付现金，或在值机 / 销售柜台在线支付。）",
  notFound:"抱歉，今日菜单上没有该商品。您可以看看这些：",
  menu:"今日 Koseli 菜单共有 {n} 件商品：{secs}。点击下方选项或告诉我您想要什么！",
  empty:"菜单正在更新，请咨询乘务员。",
  howAreYou:"我很好，谢谢！😊 旅途还顺利吗？需要什么随时告诉我。",
  whoAmI:"我是{bot}，喜马拉雅航空的 Koseli 菜单助手。",
  nervous:"请放心，我们的机组经过专业培训。慢慢深呼吸，一杯热饮或小吃也许能帮您放松。💚",
  bored:"让我来帮您！美味小吃和饮品让旅途更愉快，还有适合送给家人的纪念品。要我推荐几样吗？",
  fallback:"我可以推荐饮品、小吃和礼品，告诉您价格或目的地小贴士。其他问题请联系 "+MAIL+"。",
  dest:"太好了——{d}！✈️",destGift:"带点礼物回家？这些很受欢迎：",
  chips:{recommend:"推荐一下",drinks:"饮品",snacks:"小吃",gifts:"礼品纪念品",offers:"优惠套餐",pay:"如何付款？",dest:"目的地介绍",bye:"再见",feedback:"提交反馈",menu:"查看菜单"},
  resp:"请适量饮酒 🙂"}};
// Friendly, timeless destination notes (no weather of the day, visas or news).
var PLACES={
 "Dubai":{k:/dubai|\bdxb\b|\buae\b|emirates|दुबई|迪拜/,en:"Dubai (UAE) uses the dirham (AED) and is 1 hour 45 minutes behind Nepal time. Don't miss the Burj Khalifa, Dubai Mall and its fountain show, an abra boat ride across Dubai Creek and the old souks. It's warm most of the year and very hot in summer, so drink plenty of water. Modest dress is appreciated in traditional areas.",ne:"दुबई (UAE) मा दिराम (AED) चल्छ, नेपालभन्दा १ घण्टा ४५ मिनेट पछि। बुर्ज खलिफा, दुबई मल, दुबई क्रिकमा अब्रा डुङ्गा र पुराना बजार हेर्न नबिर्सनुहोस्। गर्मी हुन्छ, पानी प्रशस्त पिउनुहोस्।"},
 "Doha":{k:/doha|qatar|\bdoh\b|दोहा|कतार|多哈|卡塔尔/,en:"Doha (Qatar) uses the riyal (QAR) and is 2 hours 45 minutes behind Nepal time. Visit Souq Waqif for spices and sweets, walk the Corniche by the sea, and see the Museum of Islamic Art. Warm to hot most of the year; modest dress is appreciated.",ne:"दोहा (कतार) मा रियाल (QAR) चल्छ, नेपालभन्दा २ घण्टा ४५ मिनेट पछि। सुक वाकिफ, कोर्निस र इस्लामिक कला सङ्ग्रहालय हेर्न लायक छन्।"},
 "Kuala Lumpur":{k:/kuala|lumpur|\bkl\b|malaysia|\bkul\b|मलेसिया|क्वालालम्पुर|吉隆坡|马来西亚/,en:"Kuala Lumpur (Malaysia) uses the ringgit (MYR) and is 2 hours 15 minutes ahead of Nepal time. See the Petronas Twin Towers, climb to the Batu Caves, and try nasi lemak or the street food on Jalan Alor. It's tropical — warm and humid with quick showers, so a small umbrella helps.",ne:"क्वालालम्पुर (मलेसिया) मा रिङ्गित (MYR) चल्छ, नेपालभन्दा २ घण्टा १५ मिनेट अगाडि। पेट्रोनास ट्विन टावर, बातु गुफा र नासी लेमक चाख्न नबिर्सनुहोस्। गर्मी र आर्द्र, छाता उपयोगी हुन्छ।"},
 "Riyadh":{k:/riyadh|\bruh\b|रियाद|利雅得/,en:"Riyadh (Saudi Arabia) uses the riyal (SAR) and is 2 hours 45 minutes behind Nepal time. The Kingdom Centre Sky Bridge, historic Diriyah and Masmak Fort are lovely to visit. The climate is hot and dry, and respecting local customs and modest dress is appreciated.",ne:"रियाद (साउदी अरब) मा रियाल (SAR) चल्छ, नेपालभन्दा २ घण्टा ४५ मिनेट पछि। किङडम सेन्टर, दिरियाह र मस्माक किल्ला हेर्न लायक छन्। मौसम तातो र सुख्खा हुन्छ।"},
 "Dammam":{k:/dammam|\bdmm\b|दम्माम|达曼/,en:"Dammam (Saudi Arabia) uses the riyal (SAR) and is 2 hours 45 minutes behind Nepal time. Enjoy the seaside Corniche and the beaches of Half Moon Bay nearby. Hot and humid in summer; modest dress is appreciated.",ne:"दम्माम (साउदी अरब) मा रियाल (SAR) चल्छ, नेपालभन्दा २ घण्टा ४५ मिनेट पछि। समुद्र किनारको कोर्निस र हाफ मुन बे रमाइला छन्।"},
 "Jeddah":{k:/jeddah|\bjed\b|jiddah|जेद्दा|吉达/,en:"Jeddah (Saudi Arabia) uses the riyal (SAR) and is 2 hours 45 minutes behind Nepal time. Walk through the historic Al-Balad old town, see King Fahd's Fountain and enjoy the Red Sea Corniche. It's warm all year.",ne:"जेद्दा (साउदी अरब) मा रियाल (SAR) चल्छ, नेपालभन्दा २ घण्टा ४५ मिनेट पछि। ऐतिहासिक अल-बलद, किङ फहद फोहोरा र लाल सागर कोर्निस हेर्न लायक छन्।"},
 "Kathmandu":{k:/kathmandu|\bktm\b|nepal|काठमाडौं|नेपाल|加德满都|尼泊尔/,en:"Welcome home to Kathmandu! 🇳🇵 The Nepali rupee (NPR) is used. Swayambhunath, Boudhanath, Pashupatinath and the Durbar Squares are wonderful, and nothing beats a plate of momo or dal bhat. A warm Namaste goes a long way!",ne:"काठमाडौंमा स्वागत छ! 🇳🇵 स्वयम्भू, बौद्ध, पशुपति र दरबार क्षेत्रहरू सुन्दर छन्। मःम र दालभातको स्वाद नबिर्सनुहोस्!"}};
function K(k){return (KT[lang]&&KT[lang][k])||KT.en[k]||""}
function KC(k){return (KT[lang]&&KT[lang].chips[k])||KT.en.chips[k]}
var kc=document.getElementById("kc"),kcM=document.getElementById("kcM"),kcC=document.getElementById("kcC"),kcI=document.getElementById("kcI"),fab=document.getElementById("kcFab");
var hist=[],dest=null,started=false,busy=false;
try{dest=sessionStorage.getItem("koseli-dest")||null}catch(e){}
/* ---------- the live menu, sorted into kinds ---------- */
var ITEMS=[];D.sections.forEach(function(s){s.items.forEach(function(i){ITEMS.push({it:i,sec:s})})});
var KIND={
 alcohol:/whisk|rum\b|\brum|vodka|\bgin\b|beer|wine|spirit|brandy|tequila|liquor|lager|ale\b|scotch|बियर|ह्विस्की|रक्सी|啤酒|威士忌|酒/i,
 hot:/\btea\b|coffee|chiya|चिया|कफी|茶|咖啡/i,
 soft:/juice|cola|coke|pepsi|fanta|sprite|\bwater\b|soda|drink|lassi|मिनरल|जुस|पेय|饮|水|果汁|可乐/i,
 sweet:/chocolate|cookie|biscuit|cake|candy|sweet|dessert|wafer|चकलेट|बिस्कुट|मिठाई|巧克力|饼干|糖/i,
 snack:/snack|chips|crisp|nut|cashew|peanut|almond|noodle|wai\s?wai|kurkure|namkeen|popcorn|cracker|bhujia|momo|sandwich|खाजा|चाउचाउ|दालमोठ|小吃|薯片|坚果|面/i,
 gift:/souvenir|gift|toy|game|cap\b|key\s?chain|model|plane|aircraft|mug|pen\b|bag|pashmina|उपहार|खेल|礼|纪念|玩具/i,
 combo:/combo|offer|dhamaka|deal|bundle|कम्बो|अफर|套餐|优惠/i};
function kindsOf(x){var txt=(x.it.name_en||"")+" "+(x.it.name_ne||"")+" "+(x.it.name_zh||"")+" "+(x.it.desc_en||"")+" "+(x.sec.name_en||"")+" "+(x.sec.name_ne||"");var out=[];for(var k in KIND){if(KIND[k].test(txt))out.push(k)}
  if(out.indexOf("alcohol")>=0){out=out.filter(function(k){return k!=="soft"})}
  if(!out.length)out.push("other");return out}
ITEMS.forEach(function(x){x.kinds=kindsOf(x)});
function ofKind(k){return ITEMS.filter(function(x){return x.kinds.indexOf(k)>=0})}
var PAIR={alcohol:["snack","sweet"],hot:["sweet","snack"],soft:["snack","sweet"],snack:["soft","hot","alcohol"],sweet:["hot","soft"],gift:["gift","combo"],combo:["soft","snack"],other:["snack","soft"]};
function pick(list,n,not){var seen={},out=[];list.forEach(function(x){if(out.length<n&&!seen[x.it.id]&&!(not&&not[x.it.id])){seen[x.it.id]=1;out.push(x)}});return out}
function plain(list,allowAlcohol){var a=list.filter(function(y){return y.kinds.indexOf("combo")<0&&(allowAlcohol||y.kinds.indexOf("alcohol")<0)});return a.length?a:list.filter(function(y){return allowAlcohol||y.kinds.indexOf("alcohol")<0})}
function pairFor(x){var not={};not[x.it.id]=1;var out=[];var alc=x.kinds.indexOf("alcohol")>=0||x.kinds.indexOf("snack")>=0;
  (PAIR[x.kinds.indexOf("alcohol")>=0?"alcohol":x.kinds[0]]||PAIR.other).forEach(function(k){out=out.concat(pick(plain(ofKind(k),alc&&k==="alcohol"),2,not))});return pick(out,3,not)}
function best(n){var offers=ofKind("combo");return pick(offers.concat(ITEMS),n)}
function norm(s){return String(s||"").toLowerCase().replace(/[^\p{L}\p{M}\p{N}\s&'-]/gu," ").replace(/\bwhisky\b/g,"whiskey").replace(/\bcola\b/g,"coke").replace(/\bnoodle\b/g,"noodles").replace(/\s+/g," ").trim()}
function findItems(q){
  var hits=[];var nq=" "+norm(q)+" ";
  ITEMS.forEach(function(x){var score=0;
    [x.it.name_en,x.it.name_ne,x.it.name_zh].forEach(function(n){n=norm(n);if(!n)return;
      if(nq.indexOf(" "+n+" ")>=0||(n.length>=4&&nq.indexOf(n)>=0))score+=10;
      n.split(" ").forEach(function(w){if(w.length>=4&&!/^(with|and|the|pack|large|small|combo|offer)$/.test(w)&&nq.indexOf(" "+w+" ")>=0)score+=3})});
    if(score)hits.push({x:x,s:score})});
  hits.sort(function(a,b){return b.s-a.s});return hits.map(function(h){return h.x})}
/* ---------- drawing ---------- */
function bubble(text,who){var d=document.createElement("div");d.className="kc-b "+who;d.textContent=text;kcM.appendChild(d);scroll();return d}
function cards(list){if(!list||!list.length)return;var d=document.createElement("div");d.className="kc-cards";
  d.innerHTML=list.map(function(x){var it=x.it||x;return '<button class="kc-card" data-kci="'+it.id+'"><div class="im">'+(it.photo?'<img loading="lazy" src="'+M+esc(it.photo)+'" alt="">':'<span>🛍️</span>')+'</div><div class="tx"><div class="n">'+esc(t(it,"name"))+'</div><div class="p">'+esc(price(it.price))+'</div></div></button>'}).join("");
  kcM.appendChild(d);scroll()}
function chips(list){kcC.innerHTML=(list||[]).map(function(c){return '<button data-kcc="'+esc(c[0])+'" data-kcs="'+esc(c[1]||"")+'">'+esc(c[2]||KC(c[0]))+'</button>'}).join("")}
function scroll(){setTimeout(function(){kcM.scrollTop=kcM.scrollHeight},30)}
function typing(on){var e=document.getElementById("kcTyping");if(on&&!e){e=document.createElement("div");e.id="kcTyping";e.className="kc-typing";e.innerHTML="<i></i><i></i><i></i>";kcM.appendChild(e);scroll()}if(!on&&e)e.remove()}
function defaultChips(){var c=[["recommend"],["drinks"],["snacks"],["gifts"]];if(ofKind("combo").length)c.push(["offers"]);c.push(["pay"]);if(dest)c.push(["dest"]);c.push(["feedback"],["bye"]);chips(c)}
function destChips(){chips(CH.destinations.map(function(d){return["dest-set",d,d]}).concat([["dest-set","-",K("destOther")]]))}
function say(text,list,after){bubble(text,"bot");hist.push({role:"assistant",content:text});if(list&&list.length)cards(list);if(after)after()}
/* ---------- the built-in assistant ---------- */
function local(q){
  var n=norm(q), out={text:"",items:[],chips:null,feedback:false};
  if(!ITEMS.length){out.text=K("empty");return out}
  var has=function(re){return re.test(n)};
  // destination named
  for(var d in PLACES){if(PLACES[d].k.test(n)&&!has(/how much|price|कति|多少/)){setDest(d);out.text=K("dest").replace("{d}",d)+"\n"+(PLACES[d][lang]||PLACES[d].en)+"\n\n"+K("destGift");out.items=pick(ofKind("gift").concat(ofKind("combo"),ofKind("sweet")),3);return out}}
  if(has(/\b(bye|goodbye|good bye|see you|cya|tata)\b|बिदा|बाइ|फेरि भेटौं|再见|拜拜/)){out.text=K("bye").replace("{dest}",dest&&dest!=="-"?(lang==="en"?" to "+dest:" "+dest):"");out.chips=[["feedback"]];return out}
  if(has(/\b(thank|thanks|thx|ty|dhanyabad|dhanyabaad)\b|धन्यवाद|谢谢/)){out.text=K("welcome");return out}
  if(has(/feedback|review|rating|suggestion|प्रतिक्रिया|सुझाव|反馈|建议/)){out.text=K("fbOpen");out.feedback=true;return out}
  if(has(/complain|complaint|angry|upset|bad service|worst|terrible|rude|disappoint|unhappy|गुनासो|नराम्रो|रिस|投诉|生气|差/)){out.text=K("sorry");out.feedback=true;return out}
  if(has(/\b(pay|payment|paying|card|online|cash|qr|esewa|khalti|fonepay|mastercard|credit|debit|wallet)\b|भुक्तानी|पैसा|तिर्न|कार्ड|付款|支付|现金|刷卡/)){out.text=K("payInfo");return out}
  if(has(/flight status|delay|delayed|booking|book a|ticket|baggage|luggage|refund|cancel my|visa|immigration|check.?in time|seat change|upgrade|lost|wifi|wi-fi|टिकट|झोला|सामान|फिर्ता|航班|行李|退款|签证/)){out.text=K("contact");return out}
  if(has(/^(hi|hello|hey|hii+|namaste|namaskar|good (morning|afternoon|evening))\b|नमस्ते|नमस्कार|你好|您好/)){out.text=K("helloBack");return out}
  if(has(/how are you|how r u|how are u|कस्तो छ|के छ|你好吗/)){out.text=K("howAreYou");return out}
  if(has(/who are you|your name|are you (a )?(bot|robot|human|ai)|तिमी को|तपाईं को|你是谁/)){out.text=K("whoAmI").replace("{bot}",CH.bot_name);return out}
  if(has(/nervous|scared|afraid|fear|anxious|turbulence|डर|आत्तिए|害怕|紧张/)){out.text=K("nervous");out.items=pick(ofKind("hot").concat(ofKind("soft"),ofKind("sweet")),3);return out}
  if(has(/bored|boring|nothing to do|दिक्क|无聊/)){out.text=K("bored");out.items=best(3);return out}
  if(has(/\b(destination|my trip|where i am going|tips|places to visit)\b|गन्तव्य|目的地/)){
    if(dest&&PLACES[dest]){out.text=(PLACES[dest][lang]||PLACES[dest].en);out.items=pick(ofKind("gift"),2);return out}
    out.text=K("askDest");out.chips="dest";return out}
  // a product by name
  var found=findItems(q);
  if(found.length){var x=found[0];var it=x.it;
    var txt=K("about").replace("{name}",t(it,"name")).replace("{price}",price(it.price));
    if(t(it,"desc"))txt+="\n"+t(it,"desc");
    if(x.kinds.indexOf("alcohol")>=0)txt+="\n("+K("resp")+")";
    txt+="\n"+K("paySmall");
    var pr=pairFor(x);if(pr.length)txt+="\n\n"+K("pair");
    out.text=txt;out.items=[x].concat(found.slice(1,2),pr).slice(0,4);return out}
  // a kind of product
  var want=null;
  if(has(/whisk|beer|alcohol|liquor|wine|rum|vodka|spirit|drunk|बियर|रक्सी|ह्विस्की|酒/))want="alcohol";
  else if(has(/\b(tea|coffee|chiya|hot drink)\b|चिया|कफी|茶|咖啡/))want="hot";
  else if(has(/thirst|drink|juice|water|cola|soda|पेय|तिर्खा|पानी|喝|饮/))want=ofKind("soft").length?"soft":"alcohol";
  else if(has(/hungry|snack|eat|food|chips|nuts|noodle|भोक|खाजा|खान|饿|吃|小吃/))want="snack";
  else if(has(/sweet|chocolate|dessert|मिठो|चकलेट|甜|巧克力/))want="sweet";
  else if(has(/gift|souvenir|present|kids|child|family|toy|उपहार|कोसेली|बच्चा|礼|纪念/))want="gift";
  else if(has(/combo|offer|deal|discount|dhamaka|कम्बो|अफर|छुट|套餐|优惠/))want="combo";
  if(want){var list=ofKind(want);
    if(!list.length){out.text=K("notFound");out.items=best(3);return out}
    // A specific drink or food we do not carry (e.g. whisky when only beer is on the menu).
    var spec=(n.match(/whisk(e)?y|wine|vodka|\brum\b|\bgin\b|brandy|coffee|\btea\b|juice|water|chocolate|noodles?|cola|coke|beer/)||[])[0];
    if(spec&&!ITEMS.some(function(y){return norm(y.it.name_en+" "+y.it.desc_en).indexOf(spec.replace(/e?y$/,""))>=0})){
      out.text=K("notFound")+(want==="alcohol"?" ("+K("resp")+")":"");out.items=pick(list,4);return out}
    if(has(/cheap|budget|low price|less money|सस्तो|便宜/))list=list.slice().sort(function(a,b){return (+a.it.price||0)-(+b.it.price||0)});
    out.text=K("recIntro")+(want==="alcohol"?" ("+K("resp")+")":"");out.items=pick(list,4);return out}
  if(has(/cheap|budget|low price|सस्तो|便宜/)){out.text=K("recCheap");out.items=pick(ITEMS.slice().sort(function(a,b){return (+a.it.price||0)-(+b.it.price||0)}),4);return out}
  if(has(/recommend|suggest|best|popular|favourite|favorite|what should|what do you have|anything good|सुझाव|राम्रो|के छ|推荐|最好/)){out.text=K("recBest");out.items=best(4);return out}
  if(has(/\b(menu|list|items|products|all)\b|मेनु|菜单/)){var secs=D.sections.filter(function(s){return s.items.length}).map(function(s){return t(s,"name")});
    out.text=K("menu").replace("{n}",ITEMS.length).replace("{secs}",secs.join(", "));return out}
  if(has(/price|how much|cost|rate|कति|मूल्य|दाम|多少钱|价格/)){out.text=K("recIntro");out.items=best(4);return out}
  out.text=K("fallback");out.items=best(2);return out}
function setDest(d){dest=d;try{sessionStorage.setItem("koseli-dest",d)}catch(e){}}
/* ---------- talking ---------- */
function answer(q){
  var lo=local(q);
  // Feedback, goodbye and payment are answered here, the same every time.
  var fixed=lo.feedback||/\b(bye|goodbye)\b|बिदा|再见/.test(norm(q))||!CH.ai||!CHAT_URL;
  if(fixed){deliver(lo);return}
  typing(true);busy=true;
  var ctl=window.AbortController?new AbortController():null;var timer=setTimeout(function(){if(ctl)ctl.abort()},15000);
  fetch(CHAT_URL,{method:"POST",headers:{"Content-Type":"application/json"},signal:ctl?ctl.signal:undefined,
    body:JSON.stringify({messages:hist.slice(-12).map(function(m){return{role:m.role,content:m.content.slice(0,800)}}),lang:lang,destination:dest&&dest!=="-"?dest:""})})
   .then(function(r){return r.ok?r.json():{fallback:true}})
   .then(function(res){clearTimeout(timer);if(!res||res.fallback||!res.reply){deliver(lo);return}
     typing(false);busy=false;say(res.reply,(res.items||[]).map(function(id){return byId[id]}).filter(Boolean).map(function(it){return{it:it}}));defaultChips()})
   .catch(function(){clearTimeout(timer);deliver(lo)});
}
function deliver(lo){typing(true);busy=true;setTimeout(function(){typing(false);busy=false;
  say(lo.text,lo.items);
  if(lo.feedback)feedbackForm();
  if(lo.chips==="dest")destChips();else if(lo.chips)chips(lo.chips);else defaultChips()},380+Math.min(700,lo.text.length*4))}
function send(q){q=String(q||"").trim();if(!q||busy)return;bubble(q,"me");hist.push({role:"user",content:q});kcI.value="";autosize();answer(q)}
function greet(){
  say(K("hello").replace("{bot}",CH.bot_name));
  setTimeout(function(){if(dest&&dest!=="-"){defaultChips()}else{say(K("askDest"));destChips()}},500)}
function feedbackForm(){
  var f=document.createElement("div");f.className="kc-fb";var stars=0;
  f.innerHTML='<h4>'+esc(K("fbTitle"))+'</h4><p>'+esc(K("fbP"))+'</p><div class="stars">'+[1,2,3,4,5].map(function(i){return '<button type="button" data-st="'+i+'" aria-label="'+i+' / 5">★</button>'}).join("")+'</div>'
   +'<textarea rows="3" maxlength="1500" placeholder="'+esc(K("fbMsg"))+'"></textarea><div class="row3"><input maxlength="80" placeholder="'+esc(K("fbName"))+'"><input maxlength="30" inputmode="tel" placeholder="'+esc(K("fbPhone"))+'"><input maxlength="12" placeholder="'+esc(K("fbPnr"))+'" style="text-transform:uppercase"></div><small class="err"></small><button type="button" class="send">'+esc(K("fbSend"))+'</button>';
  f.addEventListener("click",function(e){var b=e.target.closest("button");if(!b)return;
    if(b.hasAttribute("data-st")){stars=+b.getAttribute("data-st");Array.prototype.forEach.call(f.querySelectorAll("[data-st]"),function(s){s.className=+s.getAttribute("data-st")<=stars?"on":""});return}
    if(b.className==="send"){var ins=f.querySelectorAll("input"),msg=f.querySelector("textarea").value.trim();
      if(!stars&&!msg){f.querySelector(".err").textContent=K("fbNeed");return}
      if(!FB_URL){f.remove();say(K("fbFail"));return}
      b.disabled=true;
      fetch(FB_URL,{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({rating:stars||null,message:msg,name:ins[0].value.trim(),phone:ins[1].value.trim(),pnr:ins[2].value.trim(),destination:dest&&dest!=="-"?dest:"",lang:lang})})
       .then(function(r){f.remove();say(r.ok?K("fbThanks"):K("fbFail"));defaultChips()})
       .catch(function(){f.remove();say(K("fbFail"))})}});
  kcM.appendChild(f);scroll()}
function labels(){document.getElementById("kcFabL").textContent=K("fab");document.getElementById("kcName").textContent=CH.bot_name;
  document.getElementById("kcSub").textContent=K("sub");document.getElementById("kcPay").innerHTML='<span>💵</span><span>'+K("pay")+'</span>';
  kcI.placeholder=K("ph");document.getElementById("kcFbl").textContent=K("fbLink");document.getElementById("kcAv").innerHTML=document.querySelector(".logo").innerHTML||"<b>H9</b>"}
function openChat(){kc.className="kc open";fab.style.display="none";labels();history.pushState({chat:1},"");
  if(!started){started=true;greet()}setTimeout(function(){if(window.innerWidth>600)kcI.focus()},250)}
function closeChat(){kc.className="kc";fab.style.display=""}
function autosize(){kcI.style.height="auto";kcI.style.height=Math.min(110,kcI.scrollHeight)+"px"}
if(CH.enabled===false){fab.style.display="none"}else{
  labels();try{if(!sessionStorage.getItem("koseli-chat-seen")){fab.className+=" pulse";sessionStorage.setItem("koseli-chat-seen","1")}}catch(e){}
  fab.addEventListener("click",openChat);
  document.getElementById("kcX").addEventListener("click",function(){history.back()});
  document.getElementById("kcF").addEventListener("submit",function(e){e.preventDefault();send(kcI.value)});
  kcI.addEventListener("input",autosize);
  kcI.addEventListener("keydown",function(e){if(e.key==="Enter"&&!e.shiftKey){e.preventDefault();send(kcI.value)}});
  document.getElementById("kcFbl").addEventListener("click",function(){say(K("fbOpen"));feedbackForm()});
  kc.addEventListener("click",function(e){var b=e.target.closest("button");if(!b)return;
    if(b.hasAttribute("data-kci")){var it=byId[b.getAttribute("data-kci")];if(it)open(detail(it));return}
    if(b.hasAttribute("data-kcc")){var c=b.getAttribute("data-kcc");
      if(c==="dest-set"){var d=b.getAttribute("data-kcs");bubble(b.textContent,"me");hist.push({role:"user",content:b.textContent});
        if(d==="-"){setDest("-");say(K("helloBack"));defaultChips()}else{deliver(local(d))}return}
      if(c==="feedback"){bubble(b.textContent,"me");say(K("fbOpen"));feedbackForm();return}
      send(b.textContent)}});
  window.addEventListener("popstate",function(){if(ov.className.indexOf("open")<0&&kc.className.indexOf("open")>=0)closeChat()});
}
"""
