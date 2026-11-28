"""
AI Course Maker — Streamlit frontend
Connects to the Next.js backend at http://localhost:3000/api/orchestrate
"""

import json
import requests
import streamlit as st

BACKEND_URL = "http://localhost:3000/api/orchestrate"

st.set_page_config(page_title="AI Course Maker", page_icon="📚", layout="wide")

st.title("📚 AI Course Maker")
st.caption("Turn any learning goal into a full personalized course — textbook, quiz, schedule, projects, and career paths.")

# ── Inputs ────────────────────────────────────────────────────────────────────

col_topic, col_time = st.columns([3, 1])

with col_topic:
    topic = st.text_input(
        "What do you want to learn?",
        placeholder="e.g. I want to learn linear algebra for machine learning",
    )

with col_time:
    time_commitment = st.selectbox("Time commitment", ["2 weeks", "4 weeks", "8 weeks"], index=2)

generate = st.button("Generate my course", type="primary", disabled=not topic.strip())

# ── Generation ────────────────────────────────────────────────────────────────

if generate and topic.strip():
    results: dict[str, str] = {}
    status_box = st.empty()

    with status_box.container():
        st.info("⏳ Building your course… this takes a couple of minutes. Results will appear all at once when ready.")

    try:
        payload = {
            "topic": topic.strip(),
            "timeCommitment": time_commitment,
            "selectedAgents": ["quiz", "scheduling", "projects", "careers"],
        }

        with requests.post(BACKEND_URL, json=payload, stream=True, timeout=720) as resp:
            resp.raise_for_status()
            buffer = ""
            for raw_chunk in resp.iter_content(chunk_size=None, decode_unicode=True):
                buffer += raw_chunk
                # SSE events are separated by double newlines
                while "\n\n" in buffer:
                    event_text, buffer = buffer.split("\n\n", 1)
                    for line in event_text.splitlines():
                        if not line.startswith("data: "):
                            continue
                        try:
                            event = json.loads(line[6:])
                        except json.JSONDecodeError:
                            continue

                        if event.get("type") == "result":
                            step = event.get("step", "")
                            content = event.get("content", "")
                            if step in ("author", "quiz", "scheduling", "projects", "careers"):
                                results[step] = content

                        elif event.get("type") == "done":
                            break

    except requests.exceptions.ConnectionError:
        status_box.error(
            "❌ Could not connect to the backend at `localhost:3000`. "
            "Make sure the Next.js dev server is running (`npm run dev` in the coursemaker folder)."
        )
        st.stop()
    except requests.exceptions.HTTPError as e:
        status_box.error(f"❌ Backend returned an error: {e}")
        st.stop()
    except Exception as e:
        status_box.error(f"❌ Unexpected error: {e}")
        st.stop()

    status_box.empty()

    if not results:
        st.error("No results were returned. Check that the backend is running and the pipeline completed successfully.")
        st.stop()

    st.success("✅ Course ready!")

    # ── Results tabs ──────────────────────────────────────────────────────────

    tab_labels = []
    tab_keys = []
    for key, label in [
        ("author",     "📖 Textbook"),
        ("quiz",       "❓ Quiz"),
        ("scheduling", "📅 Schedule"),
        ("projects",   "🛠️ Projects"),
        ("careers",    "💼 Careers"),
    ]:
        if key in results:
            tab_labels.append(label)
            tab_keys.append(key)

    if not tab_labels:
        st.warning("Pipeline finished but no content was returned.")
        st.stop()

    tabs = st.tabs(tab_labels)

    for tab, key in zip(tabs, tab_keys):
        with tab:
            content = results[key]

            if key == "quiz":
                # Try to parse and render quiz JSON nicely
                try:
                    # Quiz content may be wrapped in a markdown fence
                    raw = content.strip()
                    if raw.startswith("```"):
                        raw = raw.split("\n", 1)[1].rsplit("```", 1)[0].strip()
                    quiz = json.loads(raw)
                    st.subheader(quiz.get("title", "Quiz"))
                    questions = quiz.get("questions", [])
                    if questions:
                        for i, q in enumerate(questions, 1):
                            with st.expander(f"Q{i}: {q.get('prompt', '')}", expanded=(i == 1)):
                                opts = q.get("options", {})
                                for opt_key, opt_val in opts.items():
                                    st.write(f"**{opt_key}.** {opt_val}")
                                correct = q.get("answer", [])
                                st.markdown(f"✅ **Answer:** {', '.join(correct)}")
                                explanation = q.get("explanation", "")
                                if explanation:
                                    st.caption(f"💡 {explanation}")
                    else:
                        st.markdown(content)
                except (json.JSONDecodeError, KeyError, TypeError):
                    # Fallback: render as plain markdown
                    st.markdown(content)
            else:
                st.markdown(content)
