#pragma once

#include "agent/conversation_history.h"

#include <cstdlib>
#include <map>
#include <set>
#include <stdexcept>

namespace fastllm {

// Cloud parsing is opt-in. A local-only deployment must never send PDFs externally.
inline std::string paper_mode(const IInferenceEngine& model) {
    if (model.supports_files()) return "files";
    const char* provider = std::getenv("SHUMING_OCR_PROVIDER");
    return provider && std::string(provider) == "deepseek" ? "ocr" : "local";
}

// One request, including its reauthorized history and all subsequent tool rounds.
struct PaperContext {
    using Json = nlohmann::json;
    std::map<int, Json> references;
    size_t text_bytes = 0;

    static Json schema() {
        return {{"type", "object"}, {"additionalProperties", false}, {"required", {"doc_id"}},
            {"properties", {{"doc_id", {{"type", "integer"}, {"minimum", 1}, {"maximum", 2147483647}}}}}};
    }

    static int document_id(const Json& args) {
        if (!args.is_object() || !args.contains("doc_id") || !args["doc_id"].is_number_integer()
            || args["doc_id"] < 1 || args["doc_id"] > 2147483647)
            throw std::invalid_argument("Expected a document ID");
        // Models may copy old paginated calls from the conversation. Always read the whole paper.
        for (const auto& entry : args.items()) {
            const auto& k = entry.key();
            if (k != "doc_id" && k != "start_page" && k != "page_count" && k != "offset" && k != "representation")
                throw std::invalid_argument("Unknown PDF argument");
        }
        return args["doc_id"].get<int>();
    }

    // Only change the model-facing copy. Keep call IDs, errors and evidence in their original turns.
    static void normalize_calls(Json& calls) {
        for (auto& call : calls) {
            if (!call.contains("function")) continue;
            auto& fn = call["function"];
            if (!fn.is_object() || fn.value("name", "") != "fetch_knowledge"
                || !fn.contains("arguments") || !fn["arguments"].is_string()) continue;
            auto args = Json::parse(fn["arguments"].get_ref<const std::string&>(), nullptr, false);
            if (!args.is_object() || args.size() <= 1) continue;
            try {
                fn["arguments"] = Json{{"doc_id", document_id(args)}}.dump();
            } catch (const std::invalid_argument&) {
                // Do not turn a malformed historical call into a valid request.
            }
        }
    }

    static void normalize_history(std::vector<ChatMessage>& history) {
        std::set<std::string> reads;
        for (auto& message : history) {
            if (message.role != "tool") reads.clear();
            if (message.role == "assistant") {
                normalize_calls(message.tool_calls);
                for (const auto& call : message.tool_calls) {
                    if (call.contains("function") && call["function"].is_object()
                        && call["function"].value("name", "") == "fetch_knowledge")
                        reads.insert(call.value("id", ""));
                }
            } else if (message.role == "tool" && reads.erase(message.tool_call_id)) {
                auto data = Json::parse(message.content, nullptr, false);
                if (!data.is_object() || data.contains("error") || !data.contains("representation")) continue;
                if (data.contains("start_page"))
                    data["historical_excerpt_pages"] = {data["start_page"], data.value("end_page", data["start_page"])};
                for (const auto* key : {"representation", "start_page", "end_page", "page_count",
                                        "next_page", "offset", "next_offset"}) data.erase(key);
                message.content = data.dump();
            }
        }
    }

    Json fetch(int id, const std::string& mode, const std::function<Json()>& load,
               InferParams& params, std::string& prompt, Json& new_ref) {
        new_ref = nullptr;
        auto known = references.find(id);
        if (known == references.end()) {
            if (references.size() >= 16) throw std::runtime_error("Too many PDFs");
            auto pdf = load();
            Json ref = {{"doc_id", id}, {"filename", pdf.at("filename")}, {"attachment_mode", mode},
                        {"source_sha256", pdf.at("source_sha256")}, {"extractor_version", pdf.at("extractor_version")}};
            bool duplicate = false;
            for (const auto& item : references)
                if (item.second.at("source_sha256") == ref["source_sha256"]) duplicate = true;
            if (!duplicate) {
                if (mode == "files") {
                    params.file_ids.push_back(pdf.at("file_id").get<std::string>());
                } else {
                    const auto bytes = pdf.at("content").get_ref<const std::string&>().size();
                    if (text_bytes + bytes > 4 * 1024 * 1024) throw std::runtime_error("PDF context too large");
                    prompt = document_prefix(Json::array({std::move(pdf)})) + prompt;
                    text_bytes += bytes;
                }
                new_ref = ref;
            }
            known = references.emplace(id, std::move(ref)).first;
        }
        return {{"doc_id", id}, {"filename", known->second.at("filename")},
                {"attachment_mode", known->second.at("attachment_mode")}, {"whole_document_in_context", true},
                {"status", new_ref.is_null() ? "already_loaded" : "loaded"},
                {"instruction", "The whole paper is in the user message. Answer from it now. Do not fetch this doc_id again, even for a specific page or figure."}};
    }
};

} // namespace fastllm
