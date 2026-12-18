insert into public.store_settings as current_settings (key, value, is_public)
values (
  'music',
  '{
    "enabled": true,
    "source": "melody",
    "audio_url": null,
    "audio_title": "กล่องดนตรีกล่อมนอน",
    "instrument": "musicbox",
    "floating_notes": true,
    "tint": "theme",
    "pages": "home",
    "melody": "lullaby",
    "panel": "minimal",
    "style": "vinyl",
    "autoplay": false,
    "cover_path": null,
    "cover_url": null,
    "note_color": "theme",
    "disc_color": "theme",
    "position": "bottom-left",
    "default_volume": 25,
    "loop": true,
    "shuffle": false,
    "playlist": [],
    "festive": []
  }'::jsonb,
  true
)
on conflict (key) do update
set value = (
  excluded.value ||
  case
    when jsonb_typeof(current_settings.value) = 'object' then current_settings.value
    else '{}'::jsonb
  end
) || jsonb_build_object(
  'enabled', true,
  'source', 'melody',
  'audio_title', 'กล่องดนตรีกล่อมนอน',
  'instrument', 'musicbox',
  'pages', 'home',
  'melody', 'lullaby',
  'autoplay', false
),
is_public = true;
