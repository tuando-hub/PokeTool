// Premium Bandai lottery: use the project's existing isolated WebView.
// 3DS uses the configured SMS clipboard or reference-bound email source.
//
// 2.0.38 — chờ trang / bấm / đăng nhập có kiểm chứng (port từ TD Tool, đã chạy máy thật):
//  - Mở trang: đánh dấu tài liệu cũ → chờ RỜI tài liệu cũ → chờ tải xong (readyState) → chờ đúng phần tử.
//    Trang sản phẩm báo sớm: không tìm thấy / không phải hàng rút thăm / bị đá về đăng nhập.
//  - Bấm: chờ nút bấm được thật (hiện, không bị khoá/che) → bấm → chờ BẰNG CHỨNG trang đổi.
//    Nút trước 登録 bấm lại 1 lần nếu không ăn. Nút nộp đơn KHÔNG bao giờ bấm lại:
//    trang không đổi = chắc chắn CHƯA nộp.
//  - Đăng nhập (chủ dự án 2026-12-06): form 「プレミアムバンダイIDでログイン」 trên p-bandai.jp/login/
//    TRƯỚC, nhập nguyên email (ô ghi 「ログインID／メールアドレス」); form không nhận thì mới thử nút
//    「BANDAI NAMCO IDでログイン」 (tự bỏ qua Passkey). Sai mật khẩu / xác thực 2 bước báo ngay.
//  - Điền ô: kiểm lại sau khi điền, trang vẽ lại làm mất thì điền lại (tối đa 3 lần).
//  - 応募完了 chỉ tính khi đã rời trang xác nhận/thanh toán (không còn nút 登録).
const Core = require('../core');
const Web = require('../web');
const ThreeDs = require('../services/premium_3ds');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const log = (s, type) => Core.addLog('[Premium Lottery] ' + s, type || 'info');
const debug = s => Core.debugLog('[Premium Lottery] ' + s);
const lines = s => String(s || '').split(/\r?\n/).map(x => x.trim()).filter(Boolean);
const quote = JSON.stringify;

const POLL_MS = 300;          // nhịp đọc trang khi chờ
const EFFECT_POLL_MS = 150;   // nhịp đọc trang ngay sau cú bấm

const LOGIN_ERROR_TEXT =
  'ログインIDまたはパスワードが正しくありません|ログインに失敗|ログインできません|パスワードが違います|' +
  '認証に失敗|不正なアクセス|アクセスが集中|しばらくしてから|CAPTCHA|reCAPTCHA|' +
  'login ID.*or password is incorrect|password is incorrect';
const SSO_ERROR_TEXT =
  'メールアドレスまたはパスワード|ログインIDまたはパスワード|正しくありません|incorrect|' +
  'ログインに失敗|ログインできません|パスワードが違います';

// Đã đăng nhập p-bandai: trang có link đăng xuất (trang /login/ khi chưa đăng nhập KHÔNG có — đã kiểm).
const LOGGED_IN_SELECTOR = 'a[href*="/logout"]';
// Ô nhập mã của trang xác thực 2 bước. Chỉ báo "cần xác thực 2 bước" khi CÓ ô này, không dựa vào chữ:
// trang hội viên sau khi đăng nhập có sẵn chữ như 「SMS認証」「二段階認証」 (2.0.38 báo nhầm vì vậy).
const CODE_INPUT_SELECTOR =
  'input[autocomplete="one-time-code"], input[type="tel"], input[type="number"], ' +
  'input[name*="code"], input[id*="code"], input[name*="auth"], input[id*="auth"]';

// Sau 登録 trên màn xác nhận: thấy form thẻ / nút 変更 của cổng thẻ / 応募完了 / 3DS = trang đã sang bước sau.
const AFTER_REGISTER_SCRIPT =
  '!!document.querySelector("#ccNumber_disp") || ' +
  'Array.from(document.querySelectorAll(".exec-change-button a")).some(function(e){return e.textContent.trim()==="変更"}) || ' +
  '/応募完了|本人認証|認証コード/.test(document.body?document.body.innerText:"") || ' +
  'document.querySelectorAll("iframe").length>0 || ' +
  '/FepCustomerPaymentInfoLookupResult|cardinalcommerce/i.test(location.href)';

// 応募完了 thật: có chữ 応募完了 VÀ đã rời trang xác nhận/thanh toán.
const COMPLETE_SCRIPT =
  'var t=document.body?(document.body.innerText||document.body.textContent||""):"";' +
  'var reg=Array.from(document.querySelectorAll(".exec-button a")).some(function(e){return e.textContent.trim()==="登録"});' +
  'return t.indexOf("応募完了")>=0&&!document.querySelector("#BTN2")&&!document.getElementById("pay_method_kbn")&&!reg?"YES":"NO"';

function parseJson(raw) {
  try {
    const value = JSON.parse(String(raw == null ? '' : raw));
    return value && typeof value === 'object' ? value : null;
  } catch (_) {
    return null;
  }
}

async function evaluate(wv, script) {
  const value = await Web.evalJS(
    wv,
    '(function(){try{' + script + '}catch(e){return "JS_ERROR:"+e.message}})()'
  );
  return value == null ? '' : String(value);
}

async function wait(wv, script, stopCheck, label, timeout=90000) {
  const start = Date.now();
  let last = '';

  while (Date.now() - start < timeout) {
    if (stopCheck) stopCheck();

    if (wv._destroyed) {
      throw new Error('WEBVIEW_CLOSED_' + label);
    }

    const state = await evaluate(wv, script);

    if (state === 'YES') return;

    if (state.startsWith('JS_ERROR:') && state !== last) {
      log(label + ' · đang chờ trang ổn định', 'warn');
    }

    last = state;
    await sleep(POLL_MS);
  }

  throw new Error('TIMEOUT_' + label);
}

// Tài liệu hiện tại đã tải xong.
async function waitPage(wv, stopCheck, label, timeout) {
  await wait(wv, 'return document.readyState==="complete"?"YES":"NO"', stopCheck, label, timeout);
}

// Mở URL rồi chờ RỜI tài liệu cũ (đánh dấu trước khi tải) và tài liệu mới tải xong.
// Không so URL vì trang có thể chuyển hướng (404, đăng nhập...).
async function loadPage(wv, url, stopCheck, label, timeout) {
  const token = 'pb' + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

  await evaluate(wv, 'window.__pbNavToken=' + quote(token) + ';return "OK"');
  Web.load(url, wv);
  await wait(
    wv,
    'return window.__pbNavToken!==' + quote(token) + '?"YES":"NO"',
    stopCheck,
    label + '_NAV',
    timeout
  );
  await waitPage(wv, stopCheck, label + '_DOC', timeout);
}

// Nút có thật, hiện trên màn hình, không bị khoá/che.
async function clickable(wv, selector, stopCheck, label, timeout) {
  await wait(
    wv,
    'var e=document.querySelector(' + quote(selector) + ');' +
    'if(!e||!e.isConnected||e.disabled||e.classList.contains("disabled")||e.getAttribute("aria-disabled")==="true"||!e.getClientRects().length)return "NO";' +
    'var s=getComputedStyle(e);return s.visibility!=="hidden"&&s.display!=="none"&&s.pointerEvents!=="none"?"YES":"NO"',
    stopCheck,
    label,
    timeout
  );
}

async function pageSnapshot(wv) {
  for (let i = 0; i < 3; i++) {
    const state = parseJson(await evaluate(wv, 'return JSON.stringify({url:location.href,ready:document.readyState})'));
    if (state) return state;
    await sleep(EFFECT_POLL_MS);
  }

  return {url:'', ready:''};
}

// Sau cú bấm: chờ BẰNG CHỨNG trang đổi — bước kế sẵn sàng / đổi URL / đang tải / nút biến mất-bị khoá /
// chữ lỗi. Đọc trang hỏng liên tục ngay sau cú bấm = tài liệu đang bị thay → coi như đã chuyển trang.
async function waitEffect(wv, selector, stopCheck, before, options) {
  const started = Date.now();
  const limit = options.effectMs || 12000;
  const target = selector ? 'document.querySelector(' + quote(selector) + ')' : 'null';
  const next = options.next ? '!!document.querySelector(' + quote(options.next) + ')' : 'false';
  const nextScript = options.nextScript ? '!!(' + options.nextScript + ')' : 'false';
  const script =
    'var e=' + target + ';var b=document.body?document.body.innerText:"";' +
    'return JSON.stringify({url:location.href,ready:document.readyState,' +
    'target:!!e&&e.isConnected&&!e.disabled&&e.getAttribute("aria-disabled")!=="true",' +
    'next:' + next + ',nextScript:' + nextScript + ',body:b.slice(0,600)});';
  let lost = 0;

  while (Date.now() - started < limit) {
    if (stopCheck) stopCheck();

    if (wv._destroyed) {
      throw new Error('WEBVIEW_CLOSED_EFFECT');
    }

    const state = parseJson(await evaluate(wv, script));

    if (state) {
      lost = 0;
      if (state.nextScript) return 'NEXT_READY';
      if (options.next && state.next) return 'NEXT_READY';
      if (before.url && state.url !== before.url) return 'NAVIGATED';
      if (before.ready === 'complete' && state.ready !== 'complete') return 'LOADING';
      if (selector && !state.target) return 'CHANGED';
      if (options.errorPattern && new RegExp(options.errorPattern, 'i').test(state.body || '')) return 'ERROR_TEXT';
    } else if (++lost >= 3) {
      return 'EVAL_LOST';
    }

    await sleep(EFFECT_POLL_MS);
  }

  return 'NO_CHANGE';
}

// Bấm có kiểm chứng. options:
//   next / nextScript  bằng chứng bước kế đã sẵn sàng
//   effectMs           thời gian chờ bằng chứng (mặc định 12 s)
//   retries            số lần bấm lại khi trang không đổi (mặc định 1)
//   errorPattern       chữ lỗi trên trang cũng là "đã có tác dụng" (trả 'ERROR_TEXT')
//   clickScript        script bấm riêng (phải trả "OK" / "NOT_READY")
//   final              nút NỘP ĐƠN: không bấm lại; trang không đổi → ném options.error = chắc chắn chưa nộp
//   onBeforeClick      gọi ngay trước cú bấm (đánh dấu đang nộp)
async function press(wv, selector, stopCheck, label, options) {
  options = options || {};
  const retries = options.retries === undefined ? 1 : options.retries;

  await waitPage(wv, stopCheck, label + '_PAGE', options.readyTimeout || 30000);
  await clickable(wv, selector, stopCheck, label + '_READY', options.readyTimeout || 30000);

  for (let attempt = 0; attempt <= retries; attempt++) {
    const before = await pageSnapshot(wv);
    const clickScript = options.clickScript ||
      ('var e=document.querySelector(' + quote(selector) + ');' +
       'if(!e||e.disabled||e.classList.contains("disabled")||e.getAttribute("aria-disabled")==="true")return "NOT_READY";' +
       'e.click();return "OK"');

    if (options.onBeforeClick) options.onBeforeClick();

    const result = await evaluate(wv, clickScript);

    // NOT_READY = script chưa gọi click() → chắc chắn chưa bấm.
    if (result === 'NOT_READY') {
      throw new Error('CLICK_' + label + '_NOT_READY');
    }

    // Không đọc được kết quả (trang đang chuyển?) → có thể ĐÃ bấm. Nút nộp đơn thì không đoán.
    if (result !== 'OK' && options.final) {
      throw new Error('CLICK_' + label + '_UNCONFIRMED');
    }

    const effect = await waitEffect(wv, selector, stopCheck, before, options);

    if (effect !== 'NO_CHANGE') return effect;

    const diag = parseJson(await evaluate(wv, 'return JSON.stringify({url:location.href,ready:document.readyState})'));
    if (diag) {
      log(label + ' · trang không đổi · ' + String(diag.url || '').split(/[?#]/)[0] + ' · ready=' + String(diag.ready || ''), 'warn');
    }

    if (options.final) {
      throw new Error(options.error || 'LOTTERY_REGISTER_NOT_DISPATCHED');
    }

    if (attempt < retries) {
      log(label + ' · cú bấm chưa có tác dụng, thử lại', 'warn');
      await sleep(900);
    }
  }

  throw new Error(options.error || ('CLICK_NO_EFFECT_' + label));
}

async function fillOnce(wv, data) {
  // Set and verify in one evaluation; do not expose field values in logs/errors.
  return evaluate(wv, `var data=${quote(data)};
for(var k in data){
 var e=document.querySelector(k);if(!e)return "MISSING_FIELD_"+k.slice(1);
 var expected=String(data[k]);
 var setter=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value").set;
 setter.call(e,expected);
 if(e.value!==expected)return "ASSIGNMENT_FAILED_"+k.slice(1);
 e.dispatchEvent(new Event("input",{bubbles:true}));
 e.dispatchEvent(new Event("change",{bubbles:true}));
 e.dispatchEvent(new Event("blur",{bubbles:true}));
 if(k==="#ccNumber_disp"){
  var current=document.querySelector(k);
  if(!current)return "CARD_FIELD_DISAPPEARED";
  var visible=current.value.replace(/\\D/g,"");
  var original=expected.replace(/\\D/g,"");
  if(visible && visible!==original && !(visible.length<=4 && original.endsWith(visible)) && !(visible.length>=4 && original.endsWith(visible.slice(-4)))){
   return "CARD_GATEWAY_REFORMATTED";
  }
 }
}
return "OK"`);
}

async function fillVerify(wv, data) {
  return evaluate(wv, `var data=${quote(data)};
for(var k in data){
 var e=document.querySelector(k);if(!e)return "MISSING_FIELD_"+k.slice(1);
 var expected=String(data[k]),actual=String(e.value==null?'':e.value);
 if(k==="#ccNumber_disp"){
  var visible=actual.replace(/\\D/g,""),original=expected.replace(/\\D/g,"");
  if(visible && visible!==original && !(visible.length<=4 && original.endsWith(visible)) && !(visible.length>=4 && original.endsWith(visible.slice(-4))))return "VALUE_CHANGED_"+k.slice(1);
 }else if(actual!==expected)return "VALUE_CHANGED_"+k.slice(1);
}
return "OK"`);
}

// Điền + kiểm lại sau 150 ms; trang vẽ lại làm mất giá trị thì điền lại (tối đa 3 lần).
// Không đưa giá trị (thẻ, mật khẩu) lên log/lỗi.
async function fill(wv, data, stopCheck, label) {
  let last = '';

  for (let attempt = 0; attempt < 3; attempt++) {
    await wait(
      wv,
      'return '+quote(Object.keys(data))+'.every(function(k){var e=document.querySelector(k);return e&&!e.disabled})?"YES":"NO"',
      stopCheck,
      label
    );

    const result = await fillOnce(wv, data);

    if (result !== 'OK') {
      throw new Error('FILL_'+label+'_'+result);
    }

    await sleep(150);

    const verify = await fillVerify(wv, data);

    if (verify === 'OK') {
      log(label + ' · đã xác nhận giá trị các ô nhập');
      return;
    }

    last = verify;
    log(label + ' · ô nhập bị trang xoá, điền lại', 'warn');
  }

  throw new Error('FILL_VERIFY_' + label + '_' + last);
}

// Trang sản phẩm: chờ nút giỏ của form rút thăm. Báo đúng lý do thay vì chờ đủ 60 giây khi trang
// không tìm thấy, bị đá về đăng nhập, hoặc đã tải xong mà KHÔNG có form rút thăm.
async function waitItem(wv, stopCheck, label, timeout) {
  const start = Date.now();

  while (Date.now() - start < timeout) {
    if (stopCheck) stopCheck();

    if (wv._destroyed) {
      throw new Error('WEBVIEW_CLOSED_' + label);
    }

    const state = parseJson(await evaluate(
      wv,
      'var e=document.querySelector("form[name=campaign_entry] button.pb24-item-btn__cart");' +
      'var b=document.body?document.body.innerText:"";' +
      'return JSON.stringify({has:!!e,ready:document.readyState,path:location.pathname,' +
      'notFound:/ページが見つかりません|お探しのページは見つかりません|404|Not Found/i.test(document.title+" "+b.slice(0,400))});'
    ));

    if (state) {
      if (state.has === true) return;
      if (state.notFound === true) throw new Error('LOTTERY_PRODUCT_NOT_FOUND');
      if (typeof state.path === 'string' && state.path.indexOf('/login') === 0) throw new Error('LOTTERY_LOGIN_REQUIRED');
      if (state.ready === 'complete' && Date.now() - start >= 8000) throw new Error('LOTTERY_PRODUCT_NOT_LOTTERY');
    }

    await sleep(POLL_MS);
  }

  throw new Error('TIMEOUT_' + label);
}

// Form ID Premium: sau khi bấm, xác định ĐÃ ĐĂNG NHẬP trước; chỉ khi chưa đăng nhập mới xét sai mật khẩu
// (?e=1 / chữ lỗi khi còn ở trang đăng nhập) hoặc xác thực 2 bước (phải có ô nhập mã thật).
async function checkLogin(wv, stopCheck) {
  const start = Date.now();
  let lastSignature = '';

  while (Date.now() - start < 120000) {
    if (stopCheck) stopCheck();

    if (wv._destroyed) {
      throw new Error('WEBVIEW_CLOSED_LOGIN_SUCCESS');
    }

    const state = parseJson(await evaluate(
      wv,
      'var b=document.body?document.body.innerText:"";' +
      'return JSON.stringify({path:location.pathname,search:location.search,' +
      'form:!!document.querySelector("#login_id, #btnLogin"),' +
      'loggedIn:!!document.querySelector(' + quote(LOGGED_IN_SELECTOR) + '),' +
      'codeInput:!!document.querySelector(' + quote(CODE_INPUT_SELECTOR) + '),' +
      'ready:document.readyState,length:b.length,' +
      'error:new RegExp(' + quote(LOGIN_ERROR_TEXT) + ',"i").test(b),' +
      'challenge:/二段階認証|二要素認証|ワンタイムパスワード|認証コード/.test(b)});'
    ));

    if (state) {
      const path = String(state.path || '');
      const onLoginPage = !!state.form || path.indexOf('/login') === 0;
      const signature = path + '|' + (state.form ? 'form' : 'noform') + '|' + String(state.ready) +
        (state.loggedIn ? '|loggedIn' : '') + (state.error ? '|error' : '') +
        (state.challenge ? '|challenge' : '') + (state.codeInput ? '|codeInput' : '');

      if (signature !== lastSignature) {
        lastSignature = signature;
        debug('LOGIN · ' + signature);
      }

      // Bandai trả ?e=1 khi sai ID/mật khẩu, kể cả khi giao diện đổi ngôn ngữ.
      if (/[?&]e=1(?:&|$)/.test(String(state.search || ''))) throw new Error('LOTTERY_LOGIN_FAILED');
      // Đã đăng nhập (có link đăng xuất, hết form) → xong; chữ trên trang hội viên không được lấn át.
      if (state.loggedIn && !state.form) return;
      // Chữ lỗi chỉ tính khi vẫn còn ở trang/form đăng nhập.
      if (onLoginPage && state.error) throw new Error('LOTTERY_LOGIN_FAILED');
      // Trang nhập mã thật: chưa đăng nhập, không còn form, CÓ ô nhập mã và chữ xác thực.
      if (!state.loggedIn && !state.form && state.codeInput && state.challenge) {
        throw new Error('LOTTERY_2FA_REQUIRED');
      }
      // Dự phòng (giao diện không có link đăng xuất): đã rời /login, hết form, tải xong.
      if (!state.form && path.indexOf('/login') !== 0 &&
          state.ready === 'complete' && Number(state.length || 0) > 20) return;
    }

    await sleep(POLL_MS);
  }

  throw new Error('TIMEOUT_LOGIN_SUCCESS');
}

// SSO Bandai Namco ID: tự bấm "あとで" ở trang Passkey (không tạo passkey); báo ngay khi sai mật khẩu
// hoặc cần mã xác thực; xong khi đã quay về p-bandai và không còn form đăng nhập.
async function checkSsoLogin(wv, stopCheck) {
  const start = Date.now();

  while (Date.now() - start < 120000) {
    if (stopCheck) stopCheck();

    if (wv._destroyed) {
      throw new Error('WEBVIEW_CLOSED_SSO_LOGIN');
    }

    const passkey = await evaluate(
      wv,
      'var b=document.querySelector("#btn-next");if(!b||!b.isConnected||!b.getClientRects().length)return "NO";' +
      'var page=String(document.title||"")+" "+(document.body?document.body.innerText:"");' +
      'if(!/パスキー|Passkey|生体認証|passkey/i.test(page))return "NO";' +
      'var label=String(b.innerText||b.value||"").trim();if(!/あとで|後で|Later|スキップ|Skip/i.test(label))return "NO";' +
      'b.click();return "CLICKED";'
    );

    if (passkey === 'CLICKED') {
      log('Bỏ qua bước tạo Passkey (あとで)', 'warn');
      await sleep(1500);
      continue;
    }

    const state = parseJson(await evaluate(
      wv,
      'var m=document.querySelector("#mail"),p=document.querySelector("#pass");var b=document.body?document.body.innerText:"";' +
      'return JSON.stringify({host:location.hostname,path:location.pathname,ready:document.readyState,form:!!(m&&p),length:b.length,' +
      'loggedIn:!!document.querySelector(' + quote(LOGGED_IN_SELECTOR) + '),' +
      'error:new RegExp(' + quote(SSO_ERROR_TEXT) + ',"i").test(b),' +
      'otp:/認証コード|確認コード|verification code|one-time (password|code)|ワンタイム/i.test(b)&&!m});'
    ));

    if (state) {
      const onPbandai = /p-bandai\.jp$/.test(String(state.host));
      const path = String(state.path || '');

      // Đã quay về p-bandai và đăng nhập xong → xong TRƯỚC mọi kiểm chữ (trang hội viên có sẵn chữ 「認証コード」...).
      if (onPbandai && !state.form && (state.loggedIn ||
          (path.indexOf('/login') !== 0 && state.ready === 'complete' && Number(state.length || 0) > 20))) return;
      // Chữ lỗi / trang nhập mã chỉ tính khi còn ở trang Bandai Namco ID.
      if (!onPbandai && state.error) throw new Error('LOTTERY_LOGIN_FAILED');
      if (!onPbandai && state.otp) throw new Error('LOTTERY_2FA_REQUIRED');
    }

    await sleep(POLL_MS);
  }

  throw new Error('TIMEOUT_SSO_LOGIN');
}

async function loginSso(wv, email, pass, stopCheck) {
  await press(wv, 'a[href*="bnidlogin_red"]', stopCheck, 'LOGIN_SSO', {
    effectMs:90000,
    retries:0,
    nextScript:'/bandainamcoid\\.com/.test(location.hostname)'
  });
  await waitPage(wv, stopCheck, 'LOGIN_SSO_PAGE', 90000);
  await wait(
    wv,
    'return document.querySelector("#mail")&&document.querySelector("#pass")&&document.querySelector("#btn-idpw-login")?"YES":"NO"',
    stopCheck,
    'LOGIN_SSO_FORM',
    90000
  );
  // Acc do tool tạo (Bandai Namco ID) đăng nhập bằng NGUYÊN email.
  await fill(wv, {'#mail':String(email).trim().toLowerCase(), '#pass':pass}, stopCheck, 'SSO_FORM');
  await press(wv, '#btn-idpw-login', stopCheck, 'SSO_LOGIN', {
    effectMs:90000,
    retries:0,
    errorPattern:SSO_ERROR_TEXT,
    nextScript:'!/bandainamcoid\\.com$/.test(location.hostname) || !document.querySelector("#mail")'
  });
  await checkSsoLogin(wv, stopCheck);
}

// Form 「プレミアムバンダイIDでログイン」: ô login_id ghi 「ログインID／メールアドレス」 → nhập NGUYÊN email
// (bản 2.0.37 nhập phần trước @, chỉ đúng khi login ID trùng phần đó).
async function loginForm(wv, email, pass, stopCheck) {
  await fill(wv, {'#login_id':String(email || '').trim(), '#password':pass}, stopCheck, 'LOGIN_FORM');

  const effect = await press(wv, '#btnLogin', stopCheck, 'LOGIN_BUTTON', {
    effectMs:90000,
    retries:0,
    errorPattern:LOGIN_ERROR_TEXT,
    nextScript:'!document.querySelector("#login_id, #btnLogin") && !location.pathname.startsWith("/login")'
  });

  if (effect === 'ERROR_TEXT') throw new Error('LOTTERY_LOGIN_FAILED');

  await checkLogin(wv, stopCheck);
}

// Trang p-bandai.jp/login/ có 2 ô: form 「プレミアムバンダイIDでログイン」 và nút 「BANDAI NAMCO IDでログイン」.
// Chủ dự án 2026-12-06: form trước; form không nhận email/mật khẩu thì mới thử Bandai Namco ID.
// Trả 'FORM' | 'BNID'.
async function login(wv, email, pass, stopCheck) {
  await waitPage(wv, stopCheck, 'LOGIN_PAGE_DOC', 60000);
  await wait(
    wv,
    'return (document.querySelector("#login_id")||document.querySelector("a[href*=bnidlogin_red]"))?"YES":"NO"',
    stopCheck,
    'LOGIN_PAGE_READY',
    60000
  );

  const hasForm = (await evaluate(
    wv,
    'return document.querySelector("#login_id")&&document.querySelector("#btnLogin")?"YES":"NO"'
  )) === 'YES';

  if (hasForm) {
    try {
      await loginForm(wv, email, pass, stopCheck);
      return 'FORM';
    } catch (error) {
      if (String((error && error.message) || error) !== 'LOTTERY_LOGIN_FAILED') throw error;

      log('Form ID Premium không nhận email/mật khẩu → thử BANDAI NAMCO ID', 'warn');
      await loadPage(wv, 'https://p-bandai.jp/login/', stopCheck, 'LOGIN_RELOAD', 60000);

      try {
        await wait(wv, 'return document.querySelector("a[href*=bnidlogin_red]")?"YES":"NO"', stopCheck, 'LOGIN_BNID_LINK', 15000);
      } catch (e) {
        if (/^TIMEOUT_/.test(String(e && e.message))) throw error;
        throw e;
      }
    }
  }

  await loginSso(wv, email, pass, stopCheck);
  return 'BNID';
}

function payment(form, index) {
  const cardLine = lines(form.creditList)[index-1];
  const ownerLine = lines(form.creditOwnerList)[index-1];

  if (!cardLine) return null;
  if (!ownerLine) {
    throw new Error('MISSING_CARD_OWNER_FOR_ACCOUNT_'+index);
  }

  const m = cardLine.match(
    /^([\d\s-]{13,25})\s*[-|,]\s*(\d{1,2})\s*\/\s*(\d{2,4})\s*[-|,]\s*(\d{3,4})$/
  );

  if (!m) {
    throw new Error('CARD_FORMAT_INVALID_ACCOUNT_'+index);
  }

  const number = m[1].replace(/\D/g,'');
  const month = m[2].padStart(2,'0');
  const year = m[3].slice(-2);
  const owner = ownerLine.trim().split(/\s+/);

  if (
    number.length < 13 ||
    number.length > 19 ||
    Number(month)<1 ||
    Number(month)>12 ||
    owner.length<2
  ) {
    throw new Error('CARD_DATA_INVALID_ACCOUNT_'+index);
  }

  return {
    number,
    month,
    year,
    cvv:m[4],
    first:owner[0],
    last:owner.slice(1).join(' ')
  };
}

// ============================================================
// RÚT NHIỀU SẢN PHẨM — đăng nhập 1 lần rồi lần lượt từng PRODUCT ID (theo thứ tự nhập, bỏ ID trùng).
// Sổ đã 応募 (email + PRODUCT ID, giữ 14 ngày): chạy lại không nộp trùng sản phẩm đã xong.
// Lỗi khi CHƯA nộp (kể cả bấm 登録 mà trang không đổi) → ghi lỗi sản phẩm đó, sang sản phẩm kế.
// Đã nộp mà chưa chắc kết quả → dừng acc như bản cũ, trừ khi trang đã 応募完了 thật.
// ============================================================
const LEDGER_FILE = 'premium_lottery_ledger.json';
const LEDGER_TTL_MS = 14 * 24 * 60 * 60 * 1000;
// Chắc chắn CHƯA nộp dù đã tới lúc bấm nộp: nút không bấm được, hoặc bấm mà trang không đổi.
const NOT_SENT_RX = /^(LOTTERY_REGISTER_NOT_DISPATCHED|CLICK_[A-Z_]+_NOT_READY)$/;
// Trang không nhận đăng nhập: chưa nộp gì → ghi lỗi acc rồi chạy acc kế (không dừng cả đợt).
const LOGIN_REJECT_RX = /^(LOTTERY_LOGIN_FAILED|LOTTERY_2FA_REQUIRED)$/;

function productList(value) {
  const list = String(value || '').split(/[,\s]+/).filter(Boolean);

  if (!list.length || list.some(id => !/^\d+$/.test(id))) {
    throw new Error('PRODUCT_ID_INVALID');
  }

  return Array.from(new Set(list));
}

function ledgerKey(email, product) {
  return String(email || '').trim().toLowerCase() + '|' + product;
}

function loadLedger(now) {
  const raw = Core.loadJSON(LEDGER_FILE, {});
  const ledger = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};

  for (const key of Object.keys(ledger)) {
    const at = Number(ledger[key]);
    if (!Number.isFinite(at) || now - at >= LEDGER_TTL_MS) delete ledger[key];
  }

  return ledger;
}

function markApplied(email, product) {
  const now = Date.now();
  const ledger = loadLedger(now);
  ledger[ledgerKey(email, product)] = now;
  Core.saveJSON(LEDGER_FILE, ledger);
}

function statusLabel(item) {
  if (item.status === 'APPLIED') return '応募完了';
  if (item.status === 'ALREADY') return 'đã 応募 trước đó';
  return 'LỖI ' + (item.reason || '?');
}

// Lỗi của cả acc: không bỏ qua để sang sản phẩm khác.
function isFatal(code) {
  return code === '__STOP__' ||
    code === 'Dính Paydi' ||
    code === 'Lỗi thẻ' ||
    /^WEBVIEW_CLOSED/.test(code);
}

async function pageCompleted(wv) {
  if (!wv || wv._destroyed) return false;

  try {
    return (await evaluate(wv, COMPLETE_SCRIPT)) === 'YES';
  } catch (_) {
    return false;
  }
}

async function runAccount({acc,index,form,stopCheck}) {
  const products = productList(form.productIds);

  // Kiểm cấu hình 3DS ngay đầu acc (ném lỗi trước khi mở WebView).
  // Mỗi sản phẩm tạo phiên 3DS riêng ở applyProduct.
  ThreeDs.create(form,{
    since:Date.now(),
    deadline:Date.now(),
    clipboard() { return ''; },
    log
  }).cancel();

  // Pending task is the authoritative per-account snapshot, not the UI form.
  const card = payment({creditList:acc.creditList || '',creditOwnerList:acc.creditOwnerList || ''},1);
  const email = String(acc.email || '').trim();

  if (!email.split('@')[0] || !acc.pass) {
    throw new Error('ACCOUNT_INVALID');
  }

  const byId = {};
  const todo = [];
  const ledger = loadLedger(Date.now());

  for (const product of products) {
    const at = Number(ledger[ledgerKey(email, product)]);

    if (at) {
      byId[product] = {productId:product, status:'ALREADY', at};
      log(acc.email + ' · SP ' + product + ' đã 応募完了 lúc ' + new Date(at).toLocaleString() +
        ' → bỏ qua, không nộp trùng', 'warn');
    } else {
      todo.push(product);
    }
  }

  const finish = () => {
    const results = products.map(product =>
      byId[product] || {productId:product, status:'FAILED', reason:'NOT_RUN'}
    );
    const lotterySummary = results
      .map(item => item.productId + ':' + statusLabel(item))
      .join('; ');
    const failed = results.filter(item => item.status === 'FAILED');
    const base = {
      mode:'BandaiPremium_Lottery',
      productId:products[0],
      productIds:products,
      results,
      lotterySummary
    };

    if (!failed.length) return Object.assign({ok:true, verified:true}, base);

    const applied = results
      .filter(item => item.status !== 'FAILED')
      .map(item => item.productId);

    return Object.assign({
      ok:false,
      // Các SP lỗi đều chưa nộp (không có thanh toán dở) → runner ghi lỗi và sang acc kế.
      safe:true,
      reason:'Chưa nộp: ' +
        failed.map(item => item.productId + ' (' + item.reason + ')').join(', ') +
        (applied.length ? ' · đã 応募: ' + applied.join(', ') : '')
    }, base);
  };

  if (!todo.length) {
    const result = finish();

    Core.updateCurrent({
      email:acc.email,
      step:'Bỏ qua · ' + result.lotterySummary,
      status:'Done'
    });

    return result;
  }

  const wv = Web.create('https://p-bandai.jp/login/');

  await sleep(1500);

  if (!wv) {
    throw new Error('WEBVIEW_CREATE_FAILED');
  }

  let done = false;

  const step = (n,s,tag) => {
    const prefix = tag ? tag + ' · ' : '';

    Core.updateCurrent({
      email:acc.email,
      step:prefix+n+'/8 · '+s,
      status:'Running'
    });

    log(acc.email+' · '+prefix+s);
  };

  // Bước 2→8 cho MỘT sản phẩm.
  // attempt.reviewed  đã bấm 登録 ở màn xác nhận (thẻ mới: mới mở cổng thẻ)
  // attempt.pending   đã gửi lệnh bấm NỘP ĐƠN, đang chờ bằng chứng
  // attempt.submitted bấm nộp đơn đã có bằng chứng trang đổi
  async function applyProduct(product, tag, attempt) {
    // Đã bấm nộp đơn: Dừng KHÔNG cắt ngang — chạy tới 応募完了 / lỗi đã biết, rồi mới dừng
    // trước sản phẩm kế (như TD Tool, chủ dự án 2026-11-23).
    const guard = () => {
      if (attempt.pending || attempt.submitted) return;
      if (stopCheck) stopCheck();
    };
    const threeDsOptions = {
      since:Date.now(),
      deadline:Date.now() + 15 * 60 * 1000,
      clipboard() { try { return $clipboard.text; } catch (_) { return ''; } },
      log
    };
    const threeDs = ThreeDs.create(form,threeDsOptions);

    // Xoá clipboard + đặt lại mốc 3DS ngay trước nút nộp đơn, để không đọc lại OTP của SP/acc trước.
    const beforeSubmit = minutes => {
      if (threeDs.sms) {
        try {
          $clipboard.text = '';
          log('CLIPBOARD · Đã xóa nội dung văn bản trước 登録');
        } catch (e) {
          log('CLIPBOARD · Không thể xóa clipboard: ' + String(e), 'warn');
        }
      }

      threeDsOptions.since = Date.now();
      threeDsOptions.deadline = threeDsOptions.since + minutes * 60 * 1000;
    };

    try {
      step(2,'Mở sản phẩm '+product,tag);

      await loadPage(wv, 'https://p-bandai.jp/item/item-'+product+'/', guard, 'LOTTERY_ITEM_PAGE', 60000);
      await waitItem(wv, guard, 'LOTTERY_ITEM', 60000);
      await press(wv, 'form[name=campaign_entry] button.pb24-item-btn__cart', guard, 'LOTTERY_APPLY', {
        next:'input[type=radio][name=order_no]',
        effectMs:20000,
        retries:1
      });

      step(3,'Chọn sản phẩm lottery',tag);

      await wait(
        wv,
        'return document.querySelector("input[type=radio][name=order_no]")?"YES":"NO"',
        guard,
        'LOTTERY_RADIO',
        60000
      );

      const selected = await evaluate(
        wv,
        'var e=document.querySelector("input[type=radio][name=order_no]");if(!e)return "MISSING";e.checked=true;e.dispatchEvent(new Event("change",{bubbles:true}));return "OK"'
      );

      if (selected !== 'OK') {
        throw new Error('LOTTERY_SELECT_'+selected);
      }

      await wait(
        wv,
        'var e=document.querySelector("input[type=radio][name=order_no]");return e&&e.checked?"YES":"NO"',
        guard,
        'LOTTERY_SELECTED'
      );

      // The lottery radio and payment select are on the SAME screen.
      // Do not click 内容確認へ here: that would submit the saved-card default
      // before we get a chance to select the new card.
      step(4,'Chọn phương thức thanh toán',tag);

      await wait(
        wv,
        'var s=document.getElementById("pay_method_kbn");return s&&Array.from(s.options).some(function(o){return o.value==="99"})?"YES":"NO"',
        guard,
        'LOTTERY_PAYMENT_SELECT',
        60000
      );

      // Select new card on the actual payment page and trigger the site's
      // ChgLotPaymethod() through its native change event.
      const paymentChoice = await evaluate(wv, `
var s=document.getElementById('pay_method_kbn');
var next=document.getElementById('vote_button_id');
if(!s||!next)return 'PAYMENT_SCREEN_NOT_READY';
if(${card ? 'true' : 'false'}){
 var option=Array.from(s.options).find(function(o){return o.value==='99';});
 if(!option)return 'NEW_CARD_OPTION_NOT_FOUND';
 s.value='99';
 s.dispatchEvent(new Event('input',{bubbles:true}));
 s.dispatchEvent(new Event('change',{bubbles:true}));
 return s.value==='99'&&s.selectedOptions.length&&s.selectedOptions[0].value==='99'
   ? 'NEW_CARD_SELECTED' : 'SELECT_FAILED';
}
if(s.value==='22')return 'PAYDI';
return s.value==='99'?'UNEXPECTED_NEW_CARD':'SAVED_CARD';
`);

      if (paymentChoice === 'PAYDI') throw new Error('Dính Paydi');
      if (paymentChoice !== (card ? 'NEW_CARD_SELECTED' : 'SAVED_CARD')) {
        throw new Error('LOTTERY_PAYMENT_'+paymentChoice);
      }

      if (card) {
        // Chờ handler thanh toán của trang đổi sang thẻ mới thay vì sleep mù.
        await wait(
          wv,
          'var s=document.getElementById("pay_method_kbn"),b=document.getElementById("vote_button_id");return s&&b&&b.isConnected&&s.value==="99"?"YES":"NO"',
          guard,
          'PAYMENT_NEW_CARD_READY',
          8000
        );
        log('PAYMENT · Đã chọn thẻ mới (99)', 'success');
      } else {
        log('PAYMENT · Giữ thẻ cũ mặc định');
      }

      // #vote_button_id = 内容確認へ. Phải thấy màn xác nhận (#BTN2) mới coi là đã bấm.
      await press(wv, '#vote_button_id', guard, 'LOTTERY_TO_REVIEW', {
        next:'#BTN2',
        effectMs:25000,
        retries:1
      });

      await wait(
        wv,
        'var body=document.body?document.body.innerText:"";var b=document.querySelector("#BTN2");return !document.getElementById("pay_method_kbn")&&b&&b.isConnected&&!b.disabled&&b.getClientRects().length&&/登録/.test(b.innerText||b.value||body)?"YES":"NO"',
        guard,
        'LOTTERY_REGISTER_READY',
        60000
      );

      if (!card) {
        // Thẻ đã lưu: 登録 (#BTN2) là NỘP ĐƠN THẬT. Không bấm lại; trang không đổi = chắc chắn chưa nộp.
        beforeSubmit(15);
        await press(wv, '#BTN2', guard, 'LOTTERY_REGISTER', {
          final:true,
          effectMs:30000,
          retries:0,
          error:'LOTTERY_REGISTER_NOT_DISPATCHED',
          nextScript:AFTER_REGISTER_SCRIPT,
          onBeforeClick:() => { attempt.reviewed = true; attempt.pending = true; }
        });
        attempt.submitted = true;
        log('PAYMENT · Thẻ cũ: theo dõi 応募完了 hoặc 3DS sau 登録');
      } else {
        // Thẻ mới: #BTN2 chỉ mở cổng thanh toán (hiện thẻ đã lưu + 変更), CHƯA nộp đơn.
        await press(wv, '#BTN2', guard, 'LOTTERY_REGISTER', {
          effectMs:30000,
          retries:0,
          error:'LOTTERY_REGISTER_NOT_DISPATCHED',
          nextScript:AFTER_REGISTER_SCRIPT,
          onBeforeClick:() => { attempt.reviewed = true; }
        });

        step(5,'Mở form thay đổi thẻ',tag);

        // The gateway first displays the saved card. Click 変更 to open the new-card
        // entry form. Never hardcode jsessionid.
        await wait(
          wv,
          'var a=Array.from(document.querySelectorAll(".exec-change-button a")).find(function(e){return e.textContent.trim()==="変更"});return a&&a.isConnected&&!a.disabled&&a.getClientRects().length?"YES":"NO"',
          guard,
          'CARD_CHANGE_BUTTON',
          90000
        );
        await press(wv, '.exec-change-button a', guard, 'CARD_CHANGE', {
          next:'#ccNumber_disp',
          effectMs:25000,
          retries:1
        });
        log('PAYMENT · Đã bấm 変更, chờ form nhập thẻ mới');

        await wait(wv, 'return document.querySelector("#ccNumber_disp")?"YES":"NO"', guard, 'NEW_CARD_FORM', 90000);

        step(6,'Nhập thông tin thẻ',tag);

        if (card.cvv.length === 4) {
          await evaluate(wv, 'var e=document.querySelector("#securityCode");if(e)e.maxLength=4;return "OK"');
        }

        await fill(
          wv,
          {
            '#ccNumber_disp':card.number,
            '#ccExpirationMonth':card.month,
            '#ccExpirationYear_disp':card.year,
            '#securityCode':card.cvv,
            '#billingFirstName':card.first,
            '#billingLastName':card.last
          },
          guard,
          'CARD_FIELDS'
        );

        const hiddenResult = await evaluate(
          wv,
          'var n=document.querySelector("#ccNumber"),y=document.querySelector("#ccExpirationYear");if(n)n.value='+quote(card.number)+';if(y)y.value='+quote('20'+card.year)+';return "OK"'
        );

        if (hiddenResult !== 'OK') {
          throw new Error('CARD_HIDDEN_FIELDS_'+hiddenResult);
        }

        await wait(
          wv,
          'return document.querySelector("#ccNumber_disp")&&document.querySelector("#securityCode")&&document.querySelector("#securityCode").value.length>=3?"YES":"NO"',
          guard,
          'CARD_VALUES_VERIFIED'
        );

        step(7,'Xác nhận thẻ',tag);

        const confirmEffect = await press(wv, '#exec-button', guard, 'CARD_CONFIRM', {
          effectMs:30000,
          retries:0,
          error:'CARD_CONFIRM_NOT_DISPATCHED',
          nextScript:'Array.from(document.querySelectorAll(".exec-button a")).some(function(e){return e.textContent.trim()==="登録"})'
        });

        log('CARD_CONFIRM · '+confirmEffect);

        await wait(
          wv,
          'return Array.from(document.querySelectorAll(".exec-button a")).some(function(e){return e.textContent.trim()==="登録"})?"YES":"NO"',
          guard,
          'CARD_REVIEW',
          90000
        );

        // 登録 trên cổng thẻ là NỘP ĐƠN THẬT. Không bấm lại; trang không đổi = chắc chắn chưa nộp.
        beforeSubmit(5);
        await press(wv, '.exec-button a', guard, 'CARD_REGISTER', {
          final:true,
          effectMs:30000,
          retries:0,
          error:'LOTTERY_REGISTER_NOT_DISPATCHED',
          clickScript:'var a=Array.from(document.querySelectorAll(".exec-button a")).find(function(e){return e.textContent.trim()==="登録"});if(!a||a.disabled||a.getAttribute("aria-disabled")==="true")return "NOT_READY";a.click();return "OK"',
          nextScript:'/応募完了|カード情報の入力中にエラー/.test(document.body?document.body.innerText:"") || document.querySelectorAll("iframe").length>0 || /cardinalcommerce|FepCustomerPaymentInfoLookupResult/i.test(location.href)',
          onBeforeClick:() => { attempt.pending = true; }
        });
        attempt.submitted = true;
      }
      step(8, 'Theo dõi xác thực và 応募完了', tag);

      let lastPhase = '';
      let frameDiagnosed = false;
      let lastHeartbeat = 0;
      let completed = false;
      let last3dsScreen = '';
      let smsActionRequested = false;
      let smsActionLogged = false;
      let otpClipboardStart = 0;
      let lastClipboardCheck = 0;
      let clipboardCheckCount = 0;
      let clipboardPollingDone = false;
      let signatureOtpSelectors = '';
      let lastFrameUiSignature = '';
      let lastFrameUiCheck = 0;
      // Lock before dispatch: a missing acknowledgement must never resubmit OTP.
      let otpSubmitted = false;
      let otpSubmitStarted = false;
      let emailAutomationFailed = false;

      const started = Date.now();
      const maxWaitMs = 5 * 60 * 1000;

      while (Date.now() - started < maxWaitMs) {
        if (guard) guard();

        if (wv._destroyed) {
          throw new Error('WEBVIEW_CLOSED_BEFORE_COMPLETE');
        }

        const rawState = await Web.evalJS(wv, `(function(){
          try {
            var body = document.body
              ? (document.body.innerText || document.body.textContent || '')
              : '';
        
            return JSON.stringify({
              url: location.href,
              ready: document.readyState,
        
              // 2.0.38: chỉ tính khi đã rời trang xác nhận/thanh toán (không còn nút 登録).
              complete: body.includes('応募完了') &&
                !document.querySelector('#BTN2') &&
                !document.getElementById('pay_method_kbn') &&
                !Array.from(document.querySelectorAll('.exec-button a')).some(function(e){return e.textContent.trim()==='登録';}),
        
              cardError: (
                body.includes('カード情報の入力中にエラーが発生しました') ||
                (
                  body.includes('エラーが発生しました') &&
                  body.includes('応募は完了しておりません')
                )
              ),
        
              frames: document.querySelectorAll('iframe').length
            });
        
          } catch(e) {
            return JSON.stringify({
              error: String(e)
            });
          }
        })()`);

        let state = 'WAITING';
        let snapshot = null;

        try {
          snapshot = JSON.parse(String(rawState));
        } catch (_) {}

        if (snapshot && snapshot.error) {
          state = 'JS_ERROR';
        } else if (snapshot && snapshot.cardError) {
          state = 'CARD_ERROR';
        } else if (snapshot && snapshot.complete) {
          state = 'COMPLETE';
        } else if (
          snapshot &&
          /\/campaign_end\/lotsale/.test(snapshot.url || '')
        ) {
          state = 'RESULT_PENDING';
        } else if (
          snapshot &&
          (
            /FepCustomerPaymentInfoLookupResult\.do/.test(
              snapshot.url || ''
            ) ||
            snapshot.frames > 0
          )
        ) {
          state = 'THREEDS';
        } else if (!snapshot) {
          state = 'EVAL_EMPTY';
        }

        if (Date.now() - lastHeartbeat >= 30000) {
          lastHeartbeat = Date.now();
          debug('3DS · ' + state + ' · elapsed=' + Math.round((Date.now() - started) / 1000) + 's');
        }

        if (state === 'CARD_ERROR') {
          log(acc.email + ' · Lỗi thẻ', 'error');
          throw new Error('Lỗi thẻ');
        }
        
        if (state === 'COMPLETE') {
          completed = true;
          break;
        }

        if (state === 'THREEDS' && !frameDiagnosed) {
          frameDiagnosed = true;

          if (typeof Web.logFrameScriptSupport === 'function') {
            const support = Web.logFrameScriptSupport();

            if (!support.allFramesSupported) {
              log('WKUserScript all-frame unavailable', 'warn');
            }
          } else {
            log('Chưa có logFrameScriptSupport trong web.js', 'warn');
          }

          if (typeof Web.getFrameProbeReports === 'function') {
            await sleep(1500);
            const probe = await Web.getFrameProbeReports(wv);
            debug('FRAME INJECTION PROBE · ' + JSON.stringify(probe));
          }

          if (typeof Web.diagnoseFrames === 'function') {
            const diag = await Web.diagnoseFrames(wv);
            debug('FRAME CHECK · ' + JSON.stringify(diag));

            if (
              diag.frames &&
              diag.frames.some(f => f.access === 'cross_origin_blocked')
            ) {
              log('FRAME CHECK · iframe khác origin: main-frame evalJS không đọc được DOM iframe.', 'warn');
            }
          }
        }

        if (state === 'THREEDS' &&
            typeof Web.getFrameProbeReports === 'function' &&
            Date.now() - lastFrameUiCheck >= 5000) {
          lastFrameUiCheck = Date.now();
          const frameProbe = await Web.getFrameProbeReports(wv);
          const ui = frameProbe && frameProbe.uiReports || [];
          const challenge = ui.find(x =>
            /authentication\.cardinalcommerce\.com/.test(x.origin || '')
          );
          if (challenge && challenge.ui && challenge.ui.screen) {
            const screen = challenge.ui.screen;
            if (screen !== last3dsScreen) {
              last3dsScreen = screen;
              if (screen === 'METHOD_SELECTION')
                log('3DS · Đã nhận diện lựa chọn SMS/Email');
              else if (screen === 'OTP_INPUT')
                log('3DS · Đã mở màn hình OTP');
              else if (screen === 'POSSIBLE_METHOD_SELECTION')
                log('3DS SCREEN · POSSIBLE_METHOD_SELECTION · Có radio và nút, cần xác nhận bằng giao diện', 'warn');
              else if (screen === 'POSSIBLE_OTP_INPUT')
                log('3DS SCREEN · POSSIBLE_OTP_INPUT · Có ô nhập và nút, chưa xác nhận OTP', 'warn');
              else
                log('3DS SCREEN · UNKNOWN · Đang chờ giao diện 3DS ổn định');
            }
          }
          if (threeDs.enabled && challenge && challenge.ui && challenge.ui.screen === 'METHOD_SELECTION' &&
              !smsActionRequested) {
            smsActionRequested = true;
            const result = threeDs.sms ? await Web.choose3dsSms(wv) : await Web.choose3dsEmail(wv);
            debug('3DS '+threeDs.method+' AUTO · '+result);
          }
          if (smsActionRequested && !smsActionLogged &&
              typeof Web.get3dsSmsActionStatus === 'function') {
            const action = await Web.get3dsSmsActionStatus(wv);
            if (action !== 'REQUESTED' && action !== 'NONE') {
              smsActionLogged = true;
              const selected = action === 'SMS_SELECTED_NEXT_CLICKED' || action === 'EMAIL_SELECTED_NEXT_CLICKED';
              log('3DS · '+(selected ? 'Đã chọn '+(threeDs.sms?'SMS':'Email')+' → 次へ' : action),
                  selected ? 'success' : 'warn');
            }
          }
          if (challenge && challenge.ui &&
              /OTP_INPUT/.test(challenge.ui.screen || '')) {
            if (threeDs.sms && !otpClipboardStart && challenge.ui.screen === 'OTP_INPUT') {
              otpClipboardStart = Date.now();
              lastClipboardCheck = 0;
              clipboardCheckCount = 0;
              clipboardPollingDone = false;
              log('OTP · Đang chờ clipboard (2s × 15)' );
            }
            const controls = challenge.ui.controls || [];
            const field = controls.find(x => x.kind === 'field');
            const submit = controls.find(x => x.kind === 'button' && x.label === '送信');
            if (signatureOtpSelectors !== (field ? field.selector : 'NOT_FOUND') + '|' + (submit ? submit.selector : 'NOT_FOUND')) {
              signatureOtpSelectors = (field ? field.selector : 'NOT_FOUND') + '|' + (submit ? submit.selector : 'NOT_FOUND');
              log('3DS · Ô OTP '+(field?'✓':'✗')+' · Nút 送信 '+(submit?'✓':'✗'));
              debug('3DS SELECTORS · frame='+challenge.origin+' · input='+(field?field.selector:'NOT_FOUND')+' · submit='+(submit?submit.selector:'NOT_FOUND'));
            }

            // =========================================================
            // TỰ ĐỘNG NHẬP OTP + BẤM 送信 (dùng Web.autoFill / autoClick
            // để thao tác xuyên iframe cross-origin CardinalCommerce)
            // =========================================================
            if (threeDs.enabled && field && submit && !otpSubmitStarted && !emailAutomationFailed) {
              let code = null;
              try {
                code = threeDs.read(challenge.ui);
              } catch (error) {
                if (threeDs.sms) throw error;
                emailAutomationFailed = true;
                threeDs.cancel();
                log('3DS Email · '+String(error.message || error),'error');
                log('3DS Email · Tự lấy mail đã dừng; hãy nhập OTP và bấm 送信 thủ công trong WebView (vẫn chờ kết quả thanh toán)', 'warn');
              }
              const otp = code ? code.otp : '';

              if (/^\d{4,8}$/.test(otp)) {
                otpSubmitStarted = true;

                // Bước 1: nhập OTP vào ô trong iframe
                const frameOptions = {frame:'authentication.cardinalcommerce.com',referenceCode:code.referenceCode,
                  onceKey:'premium-otp-submit'};
                const fillRes = await Web.autoFill(wv, field.selector, otp, frameOptions);
                debug('3DS OTP FILL · ' + JSON.stringify(fillRes));

                if (fillRes && fillRes.status === 'OK') {
                  await sleep(300);
                  if (guard) guard();

                  // Bước 2: click nút 送信 trong iframe
                  const clickRes = await Web.autoClick(wv, submit.selector, frameOptions);
                  debug('3DS OTP SUBMIT · ' + JSON.stringify(clickRes));

                  if (clickRes && (clickRes.status === 'OK' || clickRes.status === 'ALREADY_DISPATCHED')) {
                    otpSubmitted = true;
                    clipboardPollingDone = true;
                    log('OTP · Đã gửi lệnh bấm 送信 một lần; chờ kết quả, không tự bấm lại', 'success');
                  } else {
                    log('OTP · Chưa xác nhận kết quả bấm 送信: ' + (clickRes && clickRes.status || '?') + '; không tự gửi lại', 'warn');
                  }
                } else {
                  log('OTP · Không ghi được vào ô: ' + (fillRes && fillRes.status || '?'), 'warn');
                }

                if (!otpSubmitted) {
                  log('OTP · Đã dừng tự động để tránh gửi lặp. Hãy kiểm tra màn hình 3DS trước khi thao tác thủ công.', 'warn');
                }
              }
            }
          }
          const signature = JSON.stringify(ui.map(x => ({
            origin:x.origin,ui:x.ui
          })));
          if (signature !== lastFrameUiSignature) {
            lastFrameUiSignature = signature;
          }
        }

        // Polling clipboard
        if (otpClipboardStart && !clipboardPollingDone) {
          const now = Date.now();
          const elapsed = now - otpClipboardStart;
          if (elapsed >= 30000 || clipboardCheckCount >= 15) {
            clipboardPollingDone = true;
            log('OTP · Hết 30s · Không có dữ liệu', 'warn');
          } else if (now - lastClipboardCheck >= 2000) {
            lastClipboardCheck = now;
            clipboardCheckCount++;
            let status = 'EMPTY';
            try {
              status = String($clipboard.text || '').trim() ? 'HAS_DATA' : 'EMPTY';
            } catch (_) {
              status = 'READ_ERROR';
            }
            debug('OTP · '+clipboardCheckCount+'/15 · '+status+
                ' · elapsed='+Math.round(elapsed/1000)+'s');
            if (status === 'HAS_DATA') {
              clipboardPollingDone = true;
              log('OTP · Clipboard có dữ liệu ('+clipboardCheckCount+'/15)', 'success');
            }
          }
        }
        if (state !== lastPhase) {
          lastPhase = state;

          if (state === 'THREEDS') {
            log('Đã phát hiện iframe 3DS. Hoàn tất xác thực trong WebView.', 'warn');
          } else if (state === 'RESULT_PENDING') {
            log('Đã tới trang kết quả, đang chờ 応募完了.');
          } else if (state === 'JS_ERROR') {
            log('JavaScript trang hiện tại báo lỗi.', 'warn');
          } else if (state === 'EVAL_EMPTY') {
            log('Không nhận được trạng thái WebView.', 'warn');
          }
        }

        await sleep(1000);
      }

      if (!completed) {
        throw new Error('TIMEOUT_WAITING_FOR_応募完了');
      }
    } finally {
      threeDs.cancel();
    }
  }

  try {
    step(1,'Đăng nhập');

    try {
      const via = await login(wv, email, acc.pass, stopCheck);
      log(acc.email + ' · đã đăng nhập (' + (via === 'BNID' ? 'Bandai Namco ID' : 'form ID Premium') + ')');
    } catch (error) {
      const code = String((error && error.message) || error);

      if (!LOGIN_REJECT_RX.test(code)) throw error;

      // Sai mật khẩu / cần xác thực 2 bước: chưa nộp gì → ghi lỗi acc, runner chạy acc kế.
      for (const product of todo) byId[product] = {productId:product, status:'FAILED', reason:code};
      done = true;

      const result = finish();
      result.reason = (code === 'LOTTERY_2FA_REQUIRED'
        ? 'Tài khoản cần xác thực 2 bước'
        : 'Sai email hoặc mật khẩu') + ' (' + code + ')';

      Core.updateCurrent({
        email:acc.email,
        step:'Đăng nhập · ' + result.reason,
        status:'Failed'
      });

      log(acc.email + ' · ' + result.reason, 'error');

      return result;
    }

    for (let p = 0; p < todo.length; p++) {
      const product = todo[p];
      const tag = 'SP ' + (p + 1) + '/' + todo.length + ' ' + product;
      const attempt = {reviewed:false, pending:false, submitted:false};

      try {
        await applyProduct(product, tag, attempt);
        markApplied(email, product);
        byId[product] = {productId:product, status:'APPLIED'};
        log(acc.email + ' · ' + tag + ' · 応募完了', 'success');
      } catch (error) {
        const code = String((error && error.message) || error);

        if (isFatal(code)) throw error;

        if (attempt.reviewed && await pageCompleted(wv)) {
          // Trang đã 応募完了 thật (đã rời trang xác nhận) dù vừa báo lỗi → tính là đã nộp.
          markApplied(email, product);
          byId[product] = {productId:product, status:'APPLIED'};
          log(acc.email + ' · ' + tag + ' · ' + code + ' nhưng trang đã 応募完了 → tính là đã nộp', 'warn');
        } else if (attempt.submitted || (attempt.pending && !NOT_SENT_RX.test(code))) {
          // Đã nộp (hoặc có thể đã nộp) mà chưa thấy 応募完了 → dừng acc để kiểm tra như bản cũ.
          throw new Error('SP ' + product + ' · ' + code);
        } else {
          byId[product] = {productId:product, status:'FAILED', reason:code};
          log(acc.email + ' · ' + tag + ' · chưa nộp, bỏ qua sản phẩm này: ' + code, 'warn');
        }
      }

      if (p + 1 < todo.length) {
        if (stopCheck) stopCheck();
        await sleep(1500);
      }
    }

    done = true;

    const result = finish();

    Core.updateCurrent({
      email:acc.email,
      step:'Xong · ' + result.lotterySummary,
      status:result.ok ? 'Done' : 'Failed'
    });

    log(acc.email + ' · ' + result.lotterySummary, result.ok ? 'success' : 'warn');

    return result;

  } catch (error) {
    const applied = Object.keys(byId).filter(key => byId[key].status === 'APPLIED');

    if (applied.length) {
      log(acc.email + ' · Đã 応募完了 trước khi dừng: ' + applied.join(', ') +
        ' (đã ghi sổ, chạy lại sẽ bỏ qua)', 'warn');
    }

    throw error;

  } finally {
    if (!done) {
      log(acc.email+' · Đã dừng hoặc lỗi trước khi xong các sản phẩm', 'warn');
    }

    try {
      await Web.clearSession(wv);
    } catch (_) {}

    try {
      Web.destroy(wv);
    } catch (_) {}
  }
}

module.exports = {runAccount, productList, statusLabel, LEDGER_FILE, LEDGER_TTL_MS};
