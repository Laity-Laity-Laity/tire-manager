// ============================================================
// Supabase 配置 —— 把下面两项换成你自己的 project 信息
// 获取位置：Supabase 控制台 → 你的 project → 左下角 Settings(齿轮) → API
//   Project URL      → 填入 SUPABASE_URL
//   anon public key  → 填入 SUPABASE_ANON_KEY
// 注意：anon key 设计上就是公开的，配合数据库 RLS 行级安全保护数据，
//       放在前端没有安全问题。不要把 service_role key 放到这里。
// ============================================================
window.SUPABASE_CONFIG = {
  url: 'https://vvgrqwdoxrnzhmpjypkk.supabase.co',
  anonKey: 'sb_publishable_wBTGuhLgwmR4UvVk89L-iQ_D-tGX7nb'
};
