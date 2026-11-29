# Novas Agro — প্রতিদিন সকাল ৯টার পুশ অ্যালার্ট

এই ফোল্ডারের স্ক্রিপ্ট প্রতিদিন সকাল ৯টায় (ঢাকা) Firebase-এর ডেটা দেখে অ্যালার্ট হিসাব করে
(বাকি ৳১০,০০০-এর বেশি, ৭ দিন কালেকশন নেই, স্টক কম/শেষ, ডেলিভারি বাকি, সাপ্লায়ার দেনা বেশি,
ড্যামেজ বাকি) আর অ্যাডমিন/SR অ্যাপে (FreeWebToApk দিয়ে বানানো APK) FCM পুশ পাঠায়।
অ্যাডমিন পায় পুরো ব্যবসার অ্যালার্ট, SR পায় শুধু নিজের পার্টির অ্যালার্ট।

সব ফ্রি: GitHub Actions (পাবলিক রিপো), FCM, Firebase Spark (ফ্রি) প্ল্যান। Cloud Functions লাগে না।

## কীভাবে চলে

1. অ্যাপ (APK) খুলে লগইন করলে ফোনের FCM টোকেন `fcmTokens/<ব্যবসা>/<uid>`-এ জমা হয়।
2. GitHub Actions প্রতিদিন ০৩:০০ UTC (= সকাল ৯টা ঢাকা) সময়ে `send-daily-alerts.js` চালায়।
3. স্ক্রিপ্ট প্রত্যেক ব্যবসার অ্যালার্ট হিসাব করে প্রত্যেক টোকেনে **একটা** সারাংশ মেসেজ পাঠায়।
4. একদিনে দুইবার পাঠায় না — পাঠানোর পর `pushSent/<ব্যবসা>/<তারিখ>` চিহ্ন লিখে রাখে।

## সেটআপ (একবার করতে হবে)

### ১. Firebase Console — দুই APK-র জন্য Android অ্যাপ যোগ করা
- Firebase Console → `novas-agro` প্রজেক্ট → Project settings → Your apps → **Add app → Android**।
- **Package name:** FreeWebToApk-তে ওই APK বানানোর সময় যে package name দিয়েছিলেন, হুবহু সেটাই দিতে হবে।
  অ্যাডমিন APK আর SR APK-র package name আলাদা — **দুটোর জন্যই আলাদা Android অ্যাপ** যোগ করতে হবে।
- প্রত্যেকটার `google-services.json` ডাউনলোড করে রাখুন (দুই ফাইল, একটা প্রতি APK)।

### ২. FreeWebToApk — AppMint Push চালু করে APK আবার বানানো
- FreeWebToApk অ্যাপে প্রত্যেক প্রজেক্ট (অ্যাডমিন, SR) খুলুন → **Push Notifications** কার্ড →
  **AppMint Push** চালু করুন → ওই APK-র `google-services.json` আপলোড করুন → APK আবার বানিয়ে ফোনে ইন্সটল করুন।
- ⚠️ **service-account key কখনো এখানে আপলোড করবেন না** — শুধু `google-services.json`।

### ৩. Service-account key → GitHub Secret
- Firebase Console → Project settings → **Service accounts** → **Generate new private key** → JSON ফাইল ডাউনলোড হবে।
- GitHub → `RudroRazib/novas-agro` রিপো → **Settings → Secrets and variables → Actions → New repository secret**।
- নাম: `FIREBASE_SERVICE_ACCOUNT` — ভ্যালু: JSON ফাইলের **পুরো** লেখা।
- ⚠️ এই key কাউকে পাঠাবেন না, কোডে (রিপোতে) কমিট করবেন না — শুধু Secret-এ রাখবেন।

### ৪. ফাইল আপলোড
- GitHub রিপোতে আপলোড করুন: `admin.html`, `index.html` (আগের মতো), এই `push-server/` ফোল্ডার,
  আর `.github/workflows/daily-push.yml`।
- Firebase Console → Realtime Database → **Rules** → `firebase-rules.json`-এর পুরো লেখা বসিয়ে **Publish** করুন।

### ৫. ফোনে চালু করা
- দুই অ্যাপই একবার খুলে লগইন করুন। নোটিফিকেশনের অনুমতি চাইলে **Allow** দিন।
  (অনুমতি না দিলে পুশ আসবে না — পরে Android Settings → Apps → ওই অ্যাপ → Notifications থেকে চালু করা যায়।)
- টোকেন জমা হলে পরদিন সকাল ৯টায় অ্যালার্ট আসবে।

### ৬. এখনই পরীক্ষা করা
- GitHub → রিপো → **Actions** ট্যাব → **Daily Push Alerts** → **Run workflow**।
- কাজ শেষে লগে দেখা যাবে কয়টা মেসেজ পাঠানো হয়েছে। আজ অ্যালার্ট থাকলে ফোনে পুশ আসবে।
- একই দিনে আবার Run করলে দ্বিতীয়বার পাঠাবে না (চিহ্ন দেখে বাদ দেবে)।

## সীমা (জেনে রাখা ভালো)
- পুশ আসে প্রতিদিনের সময়সূচিতে — তাৎক্ষণিক নয়। GitHub Actions-এর cron কয়েক মিনিট দেরিতে চলতে পারে।
- ফোনে ওই অ্যাপের নোটিফিকেশন বন্ধ থাকলে কিছু আসবে না।
- অ্যাপ না খুলে লগইন না করলে টোকেন জমা হয় না — প্রথমে একবার অ্যাপ খুলে লগইন করতে হবে।

## ফাইল
- `send-daily-alerts.js` — অ্যালার্ট হিসাব + FCM পাঠানো (মূল স্ক্রিপ্ট)
- `package.json` — ডিপেন্ডেন্সি (`firebase-admin`)
- `.github/workflows/daily-push.yml` — প্রতিদিনের সময়সূচি (রিপোর গোড়ায় থাকে)
