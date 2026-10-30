-- Factoring en lumpers: un lumper que lo paga/reembolsa el factoring llega con el
-- mismo descuento que la orden (orders.discount_percent).
--   sin pagar ...................... cuenta completo como gasto del camión
--   pagado, sin factoring .......... ya no cuenta (se reembolsó todo)
--   pagado, con factoring .......... cuenta solo el % que se queda el factoring
-- Ver lib/lumpers.js (lumperCost). Correr a mano en el SQL editor de Supabase;
-- antes de eso todo funciona igual, solo que el switch de factoring no guarda.
alter table order_lumpers add column if not exists factoring boolean not null default false;
notify pgrst, 'reload schema';
