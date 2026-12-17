import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
webpush.setVapidDetails(
  Deno.env.get('VAPID_SUBJECT') || 'mailto:admin@example.com',
  Deno.env.get('VAPID_PUBLIC_KEY')!,
  Deno.env.get('VAPID_PRIVATE_KEY')!,
);

Deno.serve(async (req) => {
  if (req.method !== 'POST') return new Response('Method not allowed', { status: 405 });
  const auth = req.headers.get('Authorization');
  if (auth !== `Bearer ${Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')}`) return new Response('Unauthorized', { status: 401 });

  const today = new Date();
  const iso = today.toISOString().slice(0, 10);
  const { data: products, error } = await supabase.from('products').select('id,user_id,name,expiry_date').gte('expiry_date', iso).lte('expiry_date', new Date(today.getTime() + 7 * 86400000).toISOString().slice(0, 10));
  if (error) return Response.json({ error: error.message }, { status: 500 });
  let sent = 0;
  for (const product of products || []) {
    const expiry = new Date(`${product.expiry_date}T00:00:00Z`);
    const now = new Date(`${iso}T00:00:00Z`);
    const days = Math.round((expiry.getTime() - now.getTime()) / 86400000);
    if (![7, 3, 1, 0].includes(days)) continue;
    const { data: prior } = await supabase.from('sent_expiry_reminders').select('id').eq('product_id', product.id).eq('days_before', days).eq('reminder_date', iso).maybeSingle();
    if (prior) continue;
    const { data: subscriptions } = await supabase.from('push_subscriptions').select('subscription').eq('user_id', product.user_id);
    let delivered = false;
    for (const row of subscriptions || []) {
      try {
        await webpush.sendNotification(row.subscription, JSON.stringify({
          title: days === 0 ? 'ExpiryWise · Due today' : 'ExpiryWise reminder',
          body: days === 0 ? `${product.name} expires today.` : `${product.name} expires in ${days} day${days === 1 ? '' : 's'}.`,
          url: '/',
        }));
        delivered = true; sent++;
      } catch (err) {
        if (err?.statusCode === 404 || err?.statusCode === 410) {
          await supabase.from('push_subscriptions').delete().eq('endpoint', row.subscription.endpoint);
        }
        console.error('Push delivery failed:', err);
      }
    }
    if (delivered) await supabase.from('sent_expiry_reminders').insert({ user_id: product.user_id, product_id: product.id, days_before: days, reminder_date: iso });
  }
  return Response.json({ ok: true, sent });
});
