# 🚀 Quick Start: Gemini Key Rotation

## ✅ Your Setup (Already Configured)

```env
GEMINI_API_KEY=AIzaSyDEGxfpmD1fSJlWB3eFP9ioaASHGc5Q1s8,AIzaSyCBCOH1874GpHIz5lEhSr5RGvs_GOG6QO8,AIzaSyDyIAzdP4oQ9yZ8MBay7RZMBTwaeGuBHMM
```

**✅ 3 keys configured**  
**✅ Effective limit: ~45 requests/minute (instead of 15)**

---

## 🔥 Next Step: Restart Server

```bash
# Stop the server (Ctrl+C)
# Then restart:
npm run dev
```

---

## ✅ Success Indicators

Look for these logs on startup:

```
🔑 Gemini Key Pool initialized with 3 API key(s)
✅ Gemini key rotation enabled: 3 keys with intelligent rate limit management
📊 Effective rate limit: 45 requests/minute for gemini-2.5-pro
⏱️ Sliding window: Each key enforces 15 req/60s with automatic queuing
```

---

## 🧪 Test It

Run your query again (the one that failed with 429 error):

```
Find the document that reference part number D38999/24WC35PN...
```

**Before:**
- ❌ Slave failures: 429 Too Many Requests
- ❌ Master fails

**After:**
- ✅ All slaves succeed
- ✅ Master aggregates
- ✅ Response generated

---

## 📊 Monitor Logs

You should see keys rotating with timestamp tracking:

```
🔑 Selected API key AIzaSyDE...Q1s8 (5/15 requests in last 60s, rotating to index 1)
🔑 Selected API key AIzaSyCB...QO8 (5/15 requests in last 60s, rotating to index 2)
🔑 Selected API key AIzaSyDy...HMM (5/15 requests in last 60s, rotating to index 0)
```

**If all keys hit limit (rare), you'll see:**
```
⏳ All 3 API keys at rate limit (15 req/min). Waiting 24s for next available key...
[system waits automatically - no errors]
🔑 Selected API key AIzaSyDE...Q1s8 (14/15 requests in last 60s)
✅ Processing resumes
```

---

## ⚠️ Still Having Issues?

### Issue: Still see 429 errors

**Try:**
```env
# Switch to Flash (higher rate limits)
GEMINI_MODEL=gemini-2.5-flash
```

### Issue: Keys not rotating

**Check:**
1. Server restarted? ✅
2. Logs show `keyPoolSize: 3`? ✅
3. `.env` file saved? ✅

---

## 📖 Full Documentation

- **Complete Guide**: `GEMINI_KEY_ROTATION.md`
- **Implementation Summary**: `IMPLEMENTATION_SUMMARY_GEMINI_KEY_ROTATION.md`
- **Environment Variables**: `ENVIRONMENT_VARIABLES.md`

---

**That's it! 🎉**

Your system is now configured for **3x the rate limit** with automatic load balancing.

