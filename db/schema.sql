CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS courses (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS lessons (
  id UUID PRIMARY KEY,
  course_id UUID REFERENCES courses(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  video_url TEXT NOT NULL,
  lesson_order INT NOT NULL,
  platform TEXT NOT NULL DEFAULT 'youtube'
);

CREATE TABLE IF NOT EXISTS chunks (
  id UUID PRIMARY KEY,
  lesson_id UUID REFERENCES lessons(id) ON DELETE CASCADE,
  start_sec INT NOT NULL,
  end_sec INT NOT NULL,
  content TEXT NOT NULL,
  embedding vector(1536)
);

CREATE TABLE IF NOT EXISTS concepts (
  id UUID PRIMARY KEY,
  course_id UUID REFERENCES courses(id) ON DELETE CASCADE,
  lesson_id UUID REFERENCES lessons(id) ON DELETE CASCADE,
  chunk_id UUID REFERENCES chunks(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  exact_quote TEXT NOT NULL,
  visual_ocr TEXT,
  timestamp_sec INT NOT NULL,
  embedding vector(1536)
);

CREATE TABLE IF NOT EXISTS concept_edges (
  id UUID PRIMARY KEY,
  prerequisite_id UUID REFERENCES concepts(id) ON DELETE CASCADE,
  dependent_id UUID REFERENCES concepts(id) ON DELETE CASCADE,
  justification TEXT NOT NULL,
  confidence REAL NOT NULL DEFAULT 0.9
);

CREATE TABLE IF NOT EXISTS student_mastery (
  concept_id UUID PRIMARY KEY REFERENCES concepts(id) ON DELETE CASCADE,
  mastery_score REAL NOT NULL DEFAULT 0.5,
  status TEXT NOT NULL DEFAULT 'unknown',
  attempts INT NOT NULL DEFAULT 0,
  last_tested_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_lessons_course ON lessons(course_id);
CREATE INDEX IF NOT EXISTS idx_concepts_course ON concepts(course_id);
CREATE INDEX IF NOT EXISTS idx_concepts_lesson ON concepts(lesson_id);
CREATE INDEX IF NOT EXISTS idx_edges_prereq ON concept_edges(prerequisite_id);
CREATE INDEX IF NOT EXISTS idx_edges_dependent ON concept_edges(dependent_id);
