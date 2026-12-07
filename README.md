# IceCraft CRM

Личная CRM IceCraft: заведения, касания, заказы, доставки, карта Таллинна, агенты.

- **Сайт:** GitHub Pages (этот репозиторий, ветка `main`, корень).
- **Вход и данные:** Supabase, проект `icecraft-crm` (Франкфурт). Таблица `public.docs`
  (`collection`, `id`, `data jsonb`), доступ только для пользователей из `crm_members` (RLS).
- **Карта:** `map/tallinn.pmtiles` — выгрузка Protomaps/OpenStreetMap (Эстония z0–9, Таллинн z10–14, центр z15).
  Пересобрать: `python3 tools/build_map.py <дата сборки protomaps>`.
- В репозитории нет данных клиентов. Публичный ключ Supabase в `crm-db.js` без входа ничего не открывает.

Коллекции: venues, activities, orders, places, drafts, agentlog, proposals, kb, tasks, routes, settings, emails, mailsync.

## Почта (с 08.12.2026)
- Функция Supabase `mail` (`supabase/functions/mail/index.ts`): забирает письма jaan@icecraft.ee по IMAP (mail.adm.tools:993) в коллекцию `emails`, отправляет письма из CRM по SMTP (465) и кладёт копию в «Отправленные».
- Расписание: pg_cron `mail-sync` каждые 5 минут; `mail-sync-catchup` каждую минуту, пока есть недогруженные письма (`more`). Состояние — `mailsync/state`.
- IMAP/SMTP — свой небольшой клиент (`wire.ts`) поверх `Deno.connectTls`: библиотеки imapflow/nodemailer в Edge Functions зависали. Из каждого письма берутся первые 200 КБ (текст и заголовки), вложения только списком имён.
- Пароль почты — секрет функции `MAIL_PASSWORD` (Supabase → Edge Functions → Secrets), в коде его нет.
- Письма привязываются к заведению по email из карточки (точное совпадение, затем домен, кроме gmail и т. п.).
