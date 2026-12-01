//! Token parsing and reordering for FST output
//!
//! This module parses the tagged token output from tagger FST and reorders
//! fields according to predefined orders for each token type.

use std::collections::HashMap;

use super::config::{Language, Operator};
use super::error::{Result, WeTextError};

// Const arrays for token field orders.
//
// These are the tables themselves, not the input to a table built at run time:
// [`Orders::for_token`] matches a token name against them directly, so a reorder
// allocates nothing for the ordering. Upstream built a `HashMap<String,
// Vec<String>>` — five entries and sixteen strings — on every `reorder`, which is
// once per normalized sentence.

/// One field order: the keys of a token, in the order its verbalizer reads them.
pub type Order = &'static [&'static str];

pub const TN_ORDERS_DATE: &[&str] = &["year", "month", "day"];
pub const TN_ORDERS_FRACTION: &[&str] = &["denominator", "numerator"];
pub const TN_ORDERS_MEASURE: &[&str] = &["denominator", "numerator", "value"];
pub const TN_ORDERS_MONEY: &[&str] = &["value", "currency"];
pub const TN_ORDERS_TIME: &[&str] = &["noon", "hour", "minute", "second"];

pub const EN_TN_ORDERS_DATE: &[&str] = &["preserve_order", "text", "day", "month", "year"];
pub const EN_TN_ORDERS_MONEY: &[&str] = &[
    "integer_part",
    "fractional_part",
    "quantity",
    "currency_maj",
];

pub const ITN_ORDERS_DATE: &[&str] = &["year", "month", "day"];
pub const ITN_ORDERS_FRACTION: &[&str] = &["sign", "numerator", "denominator"];
pub const ITN_ORDERS_MEASURE: &[&str] = &["numerator", "denominator", "value"];
pub const ITN_ORDERS_MONEY: &[&str] = &["currency", "value", "decimal"];
pub const ITN_ORDERS_TIME: &[&str] = &["hour", "minute", "second", "noon"];

/// Token structure representing a tagged entity
#[derive(Debug, Clone)]
pub struct Token {
    /// Token type name (e.g., "date", "money", "time")
    pub name: String,
    /// Order of fields as they were parsed
    pub order: Vec<String>,
    /// Field key-value pairs
    pub members: HashMap<String, String>,
}

impl Token {
    /// Create a new token with the given name
    pub fn new(name: &str) -> Self {
        Self {
            name: name.to_string(),
            order: Vec::new(),
            members: HashMap::new(),
        }
    }

    /// Append a key-value pair to the token.
    ///
    /// A repeated key keeps its first place in `order` and takes the last value,
    /// so a token never emits the same field twice. It used to push the key every
    /// time, and a token that reads `order` — one carrying `preserve_order:
    /// "true"`, or one whose name has no table entry — then wrote `year: "2025"`
    /// twice: a token shape no verbalizer grammar has a rule for.
    pub fn append(&mut self, key: &str, value: &str) {
        if !self.members.contains_key(key) {
            self.order.push(key.to_string());
        }
        self.members.insert(key.to_string(), value.to_string());
    }

    /// Convert token to string with specified field order.
    ///
    /// `defined_order` is [`Orders::for_token`]'s answer for this token's name:
    /// the order its verbalizer expects, `None` for a token the language has no
    /// order for. A token carrying `preserve_order: true` keeps the order its
    /// fields arrived in, which is what upstream's flag means.
    pub fn to_string_with_order(&self, defined_order: Option<Order>) -> String {
        let mut output = format!("{} {{", self.name);

        let preserve_order = self
            .members
            .get("preserve_order")
            .is_some_and(|value| value == "true");
        match (defined_order, preserve_order) {
            (Some(defined_order), false) => {
                for key in defined_order {
                    self.push_member(&mut output, key);
                }
            }
            _ => {
                for key in &self.order {
                    self.push_member(&mut output, key);
                }
            }
        }

        output.push_str(" }");
        output
    }

    /// Write one field, if the token has it.
    fn push_member(&self, output: &mut String, key: &str) {
        if let Some(value) = self.members.get(key) {
            output.push_str(&format!(" {}: \"{}\"", key, value));
        }
    }
}

/// Which table of field orders a parser uses.
///
/// The parser holds one of these rather than a map of them: the tables are
/// compile-time constants, and a sentence's reorder should not be the moment they
/// are built.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Orders {
    /// Chinese and Japanese TN. Japanese uses Chinese's orders, which is what
    /// the Python reference does.
    ZhTn,
    /// English TN.
    EnTn,
    /// Chinese and Japanese ITN.
    ZhItn,
    /// No table: English ITN, which the Python reference does not support
    /// (`NotImplementedError`), so fields keep the order they arrived in.
    None,
}

impl Orders {
    /// The table for `lang` and `operator`.
    fn of(lang: Language, operator: Operator) -> Self {
        match (lang, operator) {
            (Language::En, Operator::Tn) => Self::EnTn,
            (Language::Zh | Language::Ja, Operator::Tn) => Self::ZhTn,
            (Language::Zh | Language::Ja, Operator::Itn) => Self::ZhItn,
            _ => Self::None,
        }
    }

    /// The field order `name`'s verbalizer expects, or `None` for a token this
    /// table has no entry for — in which case the parsed order is kept.
    fn for_token(self, name: &str) -> Option<Order> {
        match (self, name) {
            (Self::ZhTn, "date") => Some(TN_ORDERS_DATE),
            (Self::ZhTn, "fraction") => Some(TN_ORDERS_FRACTION),
            (Self::ZhTn, "measure") => Some(TN_ORDERS_MEASURE),
            (Self::ZhTn, "money") => Some(TN_ORDERS_MONEY),
            (Self::ZhTn, "time") => Some(TN_ORDERS_TIME),
            (Self::EnTn, "date") => Some(EN_TN_ORDERS_DATE),
            (Self::EnTn, "money") => Some(EN_TN_ORDERS_MONEY),
            (Self::ZhItn, "date") => Some(ITN_ORDERS_DATE),
            (Self::ZhItn, "fraction") => Some(ITN_ORDERS_FRACTION),
            (Self::ZhItn, "measure") => Some(ITN_ORDERS_MEASURE),
            (Self::ZhItn, "money") => Some(ITN_ORDERS_MONEY),
            (Self::ZhItn, "time") => Some(ITN_ORDERS_TIME),
            _ => None,
        }
    }
}

/// Token parser for reordering FST output fields
///
/// Parses tagger FST output and reorders fields according to predefined orders
pub struct TokenParser {
    orders: Orders,
}

impl TokenParser {
    /// Create a new token parser for the given language and operator.
    ///
    /// # Arguments
    /// * `lang` - Language type
    /// * `operator` - Operation type (TN or ITN)
    pub fn new(lang: Language, operator: Operator) -> Self {
        Self {
            orders: Orders::of(lang, operator),
        }
    }

    /// Reorder token string fields according to predefined orders
    ///
    /// # Arguments
    /// * `input` - Tagged token string from tagger FST
    ///
    /// # Returns
    /// Reordered token string, or original input if not in token format
    ///
    /// **A token format that does not parse is an error, not the input.** This
    /// used to return `input` unchanged, which handed a string still carrying
    /// `date { year: "2024" }` to the verbalizer — a grammar that matches none of
    /// it, so the sentence's reading came out with the tags in it or with the
    /// entity silently unread. An error travels as
    /// [`crate::tn::NoReader::Failed`], which the pipeline turns into a refusal for
    /// text that would otherwise lose a character and into the unchanged text for
    /// text that would not.
    pub fn reorder(&self, input: &str) -> Result<String> {
        // Handle empty input gracefully
        if input.trim().is_empty() {
            return Ok(String::new());
        }

        // Check if input looks like token format (contains '{')
        // If not, return as-is (non-token output from FST)
        if !input.contains('{') {
            return Ok(input.to_string());
        }

        let tokens = self.parse(input)?;
        let output: Vec<String> = tokens
            .iter()
            .map(|t| t.to_string_with_order(self.orders.for_token(&t.name)))
            .collect();
        Ok(output.join(" "))
    }

    /// Helper to skip characters while a predicate is true
    fn skip_while(chars: &[char], index: &mut usize, predicate: impl Fn(char) -> bool) {
        while *index < chars.len() && predicate(chars[*index]) {
            *index += 1;
        }
    }

    /// Parse token string into structured tokens
    ///
    /// Expected format: `token_name { key1: "value1" key2: "value2" }`
    fn parse(&self, input: &str) -> Result<Vec<Token>> {
        let mut tokens = Vec::new();
        let chars: Vec<char> = input.chars().collect();
        let mut index = 0;

        while index < chars.len() {
            // Skip whitespace
            Self::skip_while(&chars, &mut index, |c| c.is_whitespace());

            if index >= chars.len() {
                break;
            }

            // Parse token name (must be alphabetic or underscore)
            let name_start = index;
            Self::skip_while(&chars, &mut index, |c| c.is_ascii_alphabetic() || c == '_');
            let name: String = chars[name_start..index].iter().collect();

            // If no valid name found, check if we're at an unexpected character
            if name.is_empty() {
                // Skip unexpected characters to prevent infinite loop
                if index < chars.len() {
                    return Err(WeTextError::TokenParseError(format!(
                        "Unexpected character '{}' at position {}",
                        chars[index], index
                    )));
                }
                break;
            }

            // Skip whitespace and opening brace '{'
            Self::skip_while(&chars, &mut index, |c| c.is_whitespace() || c == '{');

            let mut token = Token::new(&name);

            // Parse key-value pairs
            loop {
                // Skip whitespace
                Self::skip_while(&chars, &mut index, |c| c.is_whitespace());

                // Check for end of token or end of input
                if index >= chars.len() || chars[index] == '}' {
                    if index < chars.len() {
                        index += 1; // Skip '}'
                    }
                    break;
                }

                // Parse key
                let key_start = index;
                Self::skip_while(&chars, &mut index, |c| c.is_ascii_alphabetic() || c == '_');
                let key: String = chars[key_start..index].iter().collect();

                // Skip empty keys (can happen with malformed input)
                if key.is_empty() {
                    // Skip the problematic character to avoid infinite loop
                    if index < chars.len() && chars[index] != '}' {
                        index += 1;
                    }
                    continue;
                }

                // Skip ':' and spaces
                Self::skip_while(&chars, &mut index, |c| c == ':' || c == ' ');

                // Skip opening quote '"'
                if index < chars.len() && chars[index] == '"' {
                    index += 1;
                }

                // Parse value (handle escape sequences)
                let mut value = String::new();
                let mut escape = false;
                while index < chars.len() && (escape || chars[index] != '"') {
                    if escape {
                        value.push(chars[index]);
                        escape = false;
                    } else if chars[index] == '\\' {
                        escape = true;
                        value.push(chars[index]);
                    } else {
                        value.push(chars[index]);
                    }
                    index += 1;
                }

                // Skip closing quote '"'
                if index < chars.len() && chars[index] == '"' {
                    index += 1;
                }

                token.append(&key, &value);
            }

            tokens.push(token);
        }

        Ok(tokens)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_simple_token() {
        let parser = TokenParser::new(Language::Zh, Operator::Tn);
        let input = r#"date { year: "2024" month: "1" day: "15" }"#;
        let result = parser.reorder(input).unwrap();
        // Should be ordered as year, month, day
        assert!(result.contains("year: \"2024\""));
    }

    #[test]
    fn test_empty_input() {
        let parser = TokenParser::new(Language::Zh, Operator::Tn);
        assert_eq!(parser.reorder("").unwrap(), "");
        assert_eq!(parser.reorder("   ").unwrap(), "");
    }

    /// The reorder is the whole point of the parser, and the order it produces is
    /// the table's, not the tagger's: the verbalizer reads `year month day` and the
    /// tagger's fields arrive in whatever order its rule wrote them.
    #[test]
    fn a_tokens_fields_are_reordered_into_its_languages_order() {
        let parser = TokenParser::new(Language::Zh, Operator::Tn);
        assert_eq!(
            parser
                .reorder(r#"date { month: "1" day: "15" year: "2024" }"#)
                .unwrap(),
            r#"date { year: "2024" month: "1" day: "15" }"#
        );

        // Japanese uses the same table as Chinese (the Python reference does),
        // and English's date order is different on purpose.
        let japanese = TokenParser::new(Language::Ja, Operator::Tn);
        assert_eq!(
            japanese
                .reorder(r#"time { second: "1" hour: "3" minute: "30" }"#)
                .unwrap(),
            r#"time { hour: "3" minute: "30" second: "1" }"#
        );
        let english = TokenParser::new(Language::En, Operator::Tn);
        assert_eq!(
            english
                .reorder(r#"date { year: "2024" month: "1" day: "15" }"#)
                .unwrap(),
            r#"date { day: "15" month: "1" year: "2024" }"#
        );
    }

    /// `preserve_order: true` is upstream's flag for "the tagger's order is the
    /// reading", and it outranks the table.
    #[test]
    fn preserve_order_keeps_the_parsed_order() {
        let parser = TokenParser::new(Language::Zh, Operator::Tn);
        assert_eq!(
            parser
                .reorder(r#"date { preserve_order: "true" day: "15" year: "2024" }"#)
                .unwrap(),
            r#"date { preserve_order: "true" day: "15" year: "2024" }"#
        );
    }

    /// A token format that does not parse is reported, not passed through. The
    /// old `Err(_) => Ok(input.to_string())` handed a string still carrying
    /// `date { ... }` to the verbalizer, where no rule matches it and the entity's
    /// reading is lost with nothing said.
    #[test]
    fn a_token_that_does_not_parse_is_an_error_rather_than_the_input() {
        let parser = TokenParser::new(Language::Zh, Operator::Tn);
        match parser.reorder(r#"你好 { year: "2024" }"#) {
            Err(WeTextError::TokenParseError(message)) => {
                assert!(message.contains("Unexpected character"), "{message}");
            }
            other => panic!("expected a parse error, got {other:?}"),
        }
    }

    /// A repeated key used to be pushed onto `order` every time, so the token came
    /// out with the same field twice — a shape no verbalizer rule has, produced by
    /// a map that can only hold one value for it. It keeps its first position and
    /// takes the last value now.
    ///
    /// **Which tokens expose it.** A token with a defined order — `date`, `money`,
    /// `time` — emits the table's keys, so the duplicate in `order` never reached
    /// the output. The two shapes below are the ones that do read `order`, and in
    /// both of them the old code wrote the field twice: a token that says
    /// `preserve_order: "true"`, and a token whose name has no table entry.
    #[test]
    fn a_repeated_key_is_emitted_once() {
        let parser = TokenParser::new(Language::Zh, Operator::Tn);
        assert_eq!(
            parser
                .reorder(r#"date { preserve_order: "true" year: "2024" month: "1" year: "2025" }"#)
                .unwrap(),
            r#"date { preserve_order: "true" year: "2025" month: "1" }"#
        );
        assert_eq!(
            parser.reorder(r#"foo { a: "1" a: "2" }"#).unwrap(),
            r#"foo { a: "2" }"#
        );
    }
}
