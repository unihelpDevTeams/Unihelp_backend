CREATE TABLE IF NOT EXISTS feature_media (
  id BIGSERIAL PRIMARY KEY,
  entity_type TEXT NOT NULL CHECK (entity_type IN ('hostel', 'marketplace', 'story')),
  entity_id TEXT NOT NULL,
  secure_url TEXT NOT NULL,
  public_id TEXT,
  resource_type TEXT NOT NULL DEFAULT 'image' CHECK (resource_type IN ('image', 'video', 'raw')),
  position INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_feature_media_entity ON feature_media(entity_type, entity_id, position);

CREATE TABLE IF NOT EXISTS hostels (
  id TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  title TEXT NOT NULL,
  location TEXT NOT NULL,
  price NUMERIC(12, 2),
  phone TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  premium_user BOOLEAN NOT NULL DEFAULT FALSE,
  extra JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_hostels_created_at ON hostels(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_hostels_owner_id ON hostels(owner_id);
CREATE INDEX IF NOT EXISTS idx_hostels_location ON hostels(LOWER(location));
CREATE INDEX IF NOT EXISTS idx_hostels_price ON hostels(price);
CREATE INDEX IF NOT EXISTS idx_hostels_search ON hostels USING GIN (to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(location, '') || ' ' || coalesce(description, '')));

CREATE TABLE IF NOT EXISTS marketplace_items (
  id TEXT PRIMARY KEY,
  seller_id TEXT NOT NULL,
  title TEXT NOT NULL,
  category TEXT NOT NULL,
  price NUMERIC(12, 2),
  phone TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  verified BOOLEAN NOT NULL DEFAULT FALSE,
  premium_user BOOLEAN NOT NULL DEFAULT FALSE,
  extra JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_marketplace_created_at ON marketplace_items(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_marketplace_seller_id ON marketplace_items(seller_id);
CREATE INDEX IF NOT EXISTS idx_marketplace_category ON marketplace_items(LOWER(category));
CREATE INDEX IF NOT EXISTS idx_marketplace_price ON marketplace_items(price);
CREATE INDEX IF NOT EXISTS idx_marketplace_search ON marketplace_items USING GIN (to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(category, '') || ' ' || coalesce(description, '')));

ALTER TABLE marketplace_items ADD COLUMN IF NOT EXISTS is_sponsored BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE marketplace_items ADD COLUMN IF NOT EXISTS sponsored_until TIMESTAMPTZ;
ALTER TABLE marketplace_items ADD COLUMN IF NOT EXISTS sponsored_priority INTEGER NOT NULL DEFAULT 0;
ALTER TABLE marketplace_items ADD COLUMN IF NOT EXISTS sponsored_status TEXT NOT NULL DEFAULT 'inactive';

CREATE INDEX IF NOT EXISTS idx_marketplace_sponsored ON marketplace_items(is_sponsored, sponsored_until DESC, sponsored_priority DESC);

CREATE TABLE IF NOT EXISTS marketplace_reviews (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id TEXT NOT NULL REFERENCES marketplace_items(id) ON DELETE CASCADE,
  reviewer_id TEXT NOT NULL,
  reviewer_name TEXT NOT NULL DEFAULT 'UniHelp student',
  reviewer_avatar TEXT,
  seller_id TEXT NOT NULL,
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment TEXT NOT NULL DEFAULT '',
  hidden BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (listing_id, reviewer_id)
);

CREATE INDEX IF NOT EXISTS idx_marketplace_reviews_listing_created ON marketplace_reviews(listing_id, hidden, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_marketplace_reviews_seller ON marketplace_reviews(seller_id, hidden);

CREATE TABLE IF NOT EXISTS marketplace_sponsorships (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  listing_id TEXT NOT NULL REFERENCES marketplace_items(id) ON DELETE CASCADE,
  seller_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  duration_days INTEGER NOT NULL CHECK (duration_days > 0),
  amount INTEGER NOT NULL CHECK (amount > 0),
  currency TEXT NOT NULL DEFAULT 'NGN',
  status TEXT NOT NULL DEFAULT 'pending_payment',
  payment_provider TEXT NOT NULL DEFAULT 'flutterwave',
  payment_reference TEXT NOT NULL UNIQUE,
  transaction_id TEXT,
  starts_at TIMESTAMPTZ,
  expires_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_marketplace_sponsorships_listing_status ON marketplace_sponsorships(listing_id, status, expires_at DESC);
CREATE INDEX IF NOT EXISTS idx_marketplace_sponsorships_seller_created ON marketplace_sponsorships(seller_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_marketplace_sponsorships_status_expires ON marketplace_sponsorships(status, expires_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_marketplace_sponsorships_transaction ON marketplace_sponsorships(transaction_id) WHERE transaction_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS stories (
  id TEXT PRIMARY KEY,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL DEFAULT 'A student',
  author_avatar TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  genre TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  cover_image TEXT NOT NULL DEFAULT '',
  cover_public_id TEXT,
  cover_resource_type TEXT NOT NULL DEFAULT 'image',
  status TEXT NOT NULL DEFAULT 'draft',
  views INTEGER NOT NULL DEFAULT 0,
  likes INTEGER NOT NULL DEFAULT 0,
  bookmarks INTEGER NOT NULL DEFAULT 0,
  chapters_count INTEGER NOT NULL DEFAULT 0,
  comment_count INTEGER NOT NULL DEFAULT 0,
  liked_by JSONB NOT NULL DEFAULT '{}'::jsonb,
  expires_at TIMESTAMPTZ,
  extra JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_stories_created_at ON stories(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_stories_author_id ON stories(author_id);
CREATE INDEX IF NOT EXISTS idx_stories_status ON stories(status);
CREATE INDEX IF NOT EXISTS idx_stories_expires_at ON stories(expires_at);
CREATE INDEX IF NOT EXISTS idx_stories_search ON stories USING GIN (to_tsvector('simple', coalesce(title, '') || ' ' || coalesce(summary, '') || ' ' || coalesce(author_name, '') || ' ' || coalesce(genre, '')));

CREATE TABLE IF NOT EXISTS story_comments (
  id TEXT PRIMARY KEY,
  story_id TEXT NOT NULL REFERENCES stories(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL DEFAULT 'Anonymous',
  author_avatar TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_story_comments_story_created ON story_comments(story_id, created_at DESC);

CREATE TABLE IF NOT EXISTS notifications (
  id BIGSERIAL PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  message TEXT NOT NULL,
  category TEXT NOT NULL DEFAULT 'General',
  type TEXT NOT NULL DEFAULT 'general',
  url TEXT NOT NULL DEFAULT '/',
  announcement_id TEXT,
  read BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_notifications_user_created ON notifications(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS birthday_greetings (
  user_id TEXT NOT NULL,
  birthday_year INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('processing', 'failed', 'sent')),
  attempts INTEGER NOT NULL DEFAULT 0,
  attempted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ,
  PRIMARY KEY (user_id, birthday_year)
);

CREATE TABLE IF NOT EXISTS contact_messages (
  id UUID PRIMARY KEY,
  name TEXT,
  email TEXT,
  phone TEXT,
  subject TEXT,
  message TEXT,
  user_id TEXT,
  status TEXT DEFAULT 'pending',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS reports (
  id UUID PRIMARY KEY,
  user_id TEXT,
  display_name TEXT,
  email TEXT,
  report_type TEXT,
  title TEXT,
  description TEXT,
  attachments JSONB DEFAULT '[]'::jsonb,
  target_type TEXT,
  target_id UUID,
  action_taken TEXT,
  viewed_at TIMESTAMPTZ,
  status TEXT DEFAULT 'pending',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);
ALTER TABLE reports ADD COLUMN IF NOT EXISTS target_type TEXT;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS target_id UUID;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS action_taken TEXT;
ALTER TABLE reports ADD COLUMN IF NOT EXISTS viewed_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_reports_viewed_at ON reports(viewed_at) WHERE viewed_at IS NOT NULL;

CREATE TABLE IF NOT EXISTS suggestions (
  id UUID PRIMARY KEY,
  user_id TEXT,
  title TEXT,
  category TEXT,
  description TEXT,
  status TEXT DEFAULT 'pending',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS support_notes (
  id UUID PRIMARY KEY,
  entity_type VARCHAR(50),
  entity_id UUID,
  admin_id TEXT,
  admin_name TEXT,
  note TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS cgpa_tracker (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id VARCHAR NOT NULL,
  semesters JSONB NOT NULL DEFAULT '[]'::jsonb,
  cgpa VARCHAR NOT NULL,
  scale VARCHAR NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS gpa_records (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id VARCHAR NOT NULL,
  gpa DECIMAL NOT NULL,
  classification VARCHAR NOT NULL,
  courses JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS migration_status (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  checked_items JSONB NOT NULL DEFAULT '{}'::jsonb,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY,
  display_name TEXT,
  email TEXT,
  university TEXT,
  department TEXT,
  level TEXT,
  avatar TEXT,
  photo_asset JSONB,
  cover_url TEXT,
  cover_asset JSONB,
  bio TEXT,
  total_points INTEGER,
  rank_name TEXT,
  created_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ
);

ALTER TABLE users ADD COLUMN IF NOT EXISTS cover_url TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS photo_asset JSONB;
ALTER TABLE users ADD COLUMN IF NOT EXISTS cover_asset JSONB;
ALTER TABLE users ADD COLUMN IF NOT EXISTS gender TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS date_of_birth DATE;
ALTER TABLE users ADD COLUMN IF NOT EXISTS location TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS username_lower TEXT;
ALTER TABLE users ADD COLUMN IF NOT EXISTS interests TEXT[] DEFAULT '{}';
CREATE INDEX IF NOT EXISTS idx_users_username_lower ON users(username_lower);

CREATE TABLE IF NOT EXISTS bookmarks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  item_type TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS activity_feeds (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id TEXT NOT NULL,
  action TEXT,
  entity_type TEXT,
  entity_id TEXT,
  metadata JSONB,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS transactions (
  id SERIAL PRIMARY KEY,
  transaction_id TEXT UNIQUE,
  user_id TEXT,
  amount NUMERIC(12, 2),
  type TEXT,
  status TEXT,
  gateway_fee NUMERIC(12, 2),
  net_amount NUMERIC(12, 2),
  payment_method TEXT,
  customer_email TEXT,
  reference TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS tasks (
  id UUID PRIMARY KEY,
  user_id TEXT NOT NULL,
  title TEXT NOT NULL,
  description TEXT,
  due_date TIMESTAMPTZ,
  status TEXT,
  tags JSONB DEFAULT '[]'::jsonb,
  completed BOOLEAN DEFAULT false,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS friends (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id_1 TEXT NOT NULL,
  user_id_2 TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(user_id_1, user_id_2)
);

CREATE TABLE IF NOT EXISTS friend_requests (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sender_id TEXT NOT NULL,
  receiver_id TEXT NOT NULL,
  status TEXT DEFAULT 'pending',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(sender_id, receiver_id)
);

CREATE TABLE IF NOT EXISTS blocked_users (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  blocker_id TEXT NOT NULL,
  blocked_id TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(blocker_id, blocked_id)
);

CREATE TABLE IF NOT EXISTS feed_posts (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_photo TEXT,
  university TEXT,
  content TEXT NOT NULL,
  type TEXT DEFAULT 'text',
  audience TEXT DEFAULT 'everyone',
  background_preset TEXT,
  image_url TEXT,
  cloudinary_public_id TEXT,
  shared_group JSONB,
  repost_of_id UUID REFERENCES feed_posts(id) ON DELETE SET NULL,
  repost_snapshot JSONB,
  comments_count INTEGER DEFAULT 0,
  likes_count INTEGER DEFAULT 0,
  views_count INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW(),
  expires_at TIMESTAMPTZ DEFAULT (NOW() + INTERVAL '7 days')
);
CREATE INDEX IF NOT EXISTS idx_feed_posts_expires ON feed_posts(expires_at);
ALTER TABLE feed_posts ADD COLUMN IF NOT EXISTS views_count INTEGER NOT NULL DEFAULT 0;
ALTER TABLE feed_posts ADD COLUMN IF NOT EXISTS shared_group JSONB;
ALTER TABLE feed_posts ADD COLUMN IF NOT EXISTS repost_of_id UUID REFERENCES feed_posts(id) ON DELETE SET NULL;
ALTER TABLE feed_posts ADD COLUMN IF NOT EXISTS repost_snapshot JSONB;
CREATE UNIQUE INDEX IF NOT EXISTS idx_feed_posts_repost_author_source
  ON feed_posts(author_id, repost_of_id) WHERE repost_of_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS feed_post_views (
  post_id UUID NOT NULL REFERENCES feed_posts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (post_id, user_id)
);

CREATE TABLE IF NOT EXISTS feed_comments (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id UUID NOT NULL REFERENCES feed_posts(id) ON DELETE CASCADE,
  author_id TEXT NOT NULL,
  author_name TEXT NOT NULL,
  author_photo TEXT,
  text TEXT NOT NULL,
  likes_count INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS feed_post_likes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  post_id UUID NOT NULL REFERENCES feed_posts(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(post_id, user_id)
);

CREATE TABLE IF NOT EXISTS feed_comment_likes (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  comment_id UUID NOT NULL REFERENCES feed_comments(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(comment_id, user_id)
);

ALTER TABLE feed_posts ADD COLUMN IF NOT EXISTS type TEXT DEFAULT 'text';
ALTER TABLE feed_posts ADD COLUMN IF NOT EXISTS audience TEXT DEFAULT 'everyone';
ALTER TABLE feed_posts ADD COLUMN IF NOT EXISTS background_preset TEXT;

CREATE TABLE IF NOT EXISTS partnership_applications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  firebase_uid TEXT NOT NULL UNIQUE,
  email TEXT NOT NULL,
  full_name TEXT NOT NULL,
  phone TEXT NOT NULL,
  organization_name TEXT,
  institution TEXT,
  position TEXT,
  category TEXT NOT NULL CHECK (category IN ('campus_ambassador', 'media_partner', 'organization_partner', 'business_partner', 'technology_partner')),
  website TEXT,
  social_links JSONB NOT NULL DEFAULT '{}'::jsonb,
  estimated_audience INTEGER CHECK (estimated_audience IS NULL OR estimated_audience >= 0),
  prior_experience TEXT,
  proposal TEXT NOT NULL,
  requested_referral_code TEXT,
  supporting_documents JSONB NOT NULL DEFAULT '[]'::jsonb,
  logo_url TEXT,
  banner_url TEXT,
  applicant_response TEXT,
  status TEXT NOT NULL DEFAULT 'submitted' CHECK (status IN ('draft', 'submitted', 'under_review', 'additional_information_required', 'approved', 'rejected')),
  review_notes TEXT,
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE partnership_applications ADD COLUMN IF NOT EXISTS logo_url TEXT;
ALTER TABLE partnership_applications ADD COLUMN IF NOT EXISTS banner_url TEXT;
ALTER TABLE partnership_applications ADD COLUMN IF NOT EXISTS requested_referral_code TEXT;
ALTER TABLE partnership_applications ADD COLUMN IF NOT EXISTS applicant_response TEXT;
CREATE INDEX IF NOT EXISTS idx_partnership_applications_status ON partnership_applications(status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_partnership_applications_requested_referral_code
  ON partnership_applications (LOWER(requested_referral_code))
  WHERE requested_referral_code IS NOT NULL
    AND status IN ('submitted', 'under_review', 'additional_information_required', 'approved');

CREATE TABLE IF NOT EXISTS partners (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  firebase_uid TEXT NOT NULL UNIQUE,
  application_id UUID NOT NULL UNIQUE REFERENCES partnership_applications(id),
  partner_code TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  organization_name TEXT,
  category TEXT NOT NULL,
  logo_url TEXT,
  banner_url TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'terminated')),
  manager_uid TEXT,
  approved_by TEXT NOT NULL,
  approved_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE partners ADD COLUMN IF NOT EXISTS logo_url TEXT;
ALTER TABLE partners ADD COLUMN IF NOT EXISTS banner_url TEXT;
CREATE INDEX IF NOT EXISTS idx_partners_status ON partners(status, category);

CREATE TABLE IF NOT EXISTS partner_campaigns (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category TEXT,
  objectives JSONB NOT NULL DEFAULT '[]'::jsonb,
  requirements JSONB NOT NULL DEFAULT '[]'::jsonb,
  starts_at TIMESTAMPTZ,
  ends_at TIMESTAMPTZ,
  status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'scheduled', 'active', 'ended', 'cancelled')),
  requires_approval BOOLEAN NOT NULL DEFAULT TRUE,
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_partner_campaigns_status ON partner_campaigns(status, starts_at, ends_at);

CREATE TABLE IF NOT EXISTS partner_referral_codes (
  code TEXT PRIMARY KEY,
  partner_id UUID NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  campaign_id UUID REFERENCES partner_campaigns(id) ON DELETE SET NULL,
  is_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (partner_id, campaign_id)
);
CREATE INDEX IF NOT EXISTS idx_partner_referral_codes_partner ON partner_referral_codes(partner_id, is_active);

CREATE TABLE IF NOT EXISTS partner_referral_clicks (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  referral_code TEXT NOT NULL REFERENCES partner_referral_codes(code),
  visitor_hash TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'web',
  campaign_id UUID REFERENCES partner_campaigns(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_partner_referral_clicks_code_date ON partner_referral_clicks(referral_code, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_partner_referral_clicks_visitor ON partner_referral_clicks(referral_code, visitor_hash);

CREATE TABLE IF NOT EXISTS referral_attributions (
  firebase_uid TEXT PRIMARY KEY,
  partner_id UUID NOT NULL REFERENCES partners(id),
  referral_code TEXT NOT NULL REFERENCES partner_referral_codes(code),
  campaign_id UUID REFERENCES partner_campaigns(id) ON DELETE SET NULL,
  signup_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_qualifying_activity_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_referral_attributions_partner_date ON referral_attributions(partner_id, signup_at DESC);
CREATE INDEX IF NOT EXISTS idx_referral_attributions_active ON referral_attributions(partner_id, last_qualifying_activity_at DESC);

CREATE TABLE IF NOT EXISTS partner_commissions (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id UUID NOT NULL REFERENCES partners(id) ON DELETE RESTRICT,
  firebase_uid TEXT NOT NULL,
  transaction_id TEXT NOT NULL UNIQUE REFERENCES transactions(transaction_id) ON DELETE RESTRICT,
  referral_code TEXT NOT NULL REFERENCES partner_referral_codes(code) ON DELETE RESTRICT,
  subscription_amount NUMERIC(12, 2) NOT NULL CHECK (subscription_amount >= 0),
  commission_rate NUMERIC(5, 4) NOT NULL DEFAULT 0.1500 CHECK (commission_rate = 0.1500),
  commission_amount NUMERIC(12, 2) NOT NULL CHECK (commission_amount >= 0),
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'paid', 'cancelled')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_partner_commissions_partner_date ON partner_commissions(partner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_partner_commissions_status ON partner_commissions(partner_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS partner_campaign_participants (
  campaign_id UUID NOT NULL REFERENCES partner_campaigns(id) ON DELETE CASCADE,
  partner_id UUID NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
  joined_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  reviewed_by TEXT,
  reviewed_at TIMESTAMPTZ,
  PRIMARY KEY (campaign_id, partner_id)
);

CREATE TABLE IF NOT EXISTS partner_notifications (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_key TEXT NOT NULL UNIQUE,
  firebase_uid TEXT NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  read_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_partner_notifications_uid_date ON partner_notifications(firebase_uid, created_at DESC);

CREATE TABLE IF NOT EXISTS partnership_audit_logs (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_uid TEXT NOT NULL,
  action TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_partnership_audit_logs_entity ON partnership_audit_logs(entity_type, entity_id, created_at DESC);

CREATE TABLE IF NOT EXISTS partner_promotional_materials (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  campaign_id UUID REFERENCES partner_campaigns(id) ON DELETE SET NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  asset_url TEXT NOT NULL,
  asset_type TEXT NOT NULL DEFAULT 'link',
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_partner_materials_date ON partner_promotional_materials(created_at DESC);

CREATE TABLE IF NOT EXISTS partnership_announcements (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  target_categories TEXT[] NOT NULL DEFAULT '{}',
  target_partner_ids UUID[] NOT NULL DEFAULT '{}',
  created_by TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS partner_support_tickets (
  id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  partner_id UUID NOT NULL REFERENCES partners(id) ON DELETE CASCADE,
  firebase_uid TEXT NOT NULL,
  subject TEXT NOT NULL,
  message TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'in_progress', 'resolved', 'closed')),
  admin_reply TEXT,
  replied_by TEXT,
  replied_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_partner_support_uid_date ON partner_support_tickets(firebase_uid, created_at DESC);
