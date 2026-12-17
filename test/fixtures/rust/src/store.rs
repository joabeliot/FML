use crate::config::Config;

pub trait Backend {
    fn put(&mut self, key: &str, value: &str);
}

pub struct Store {
    keys: Vec<String>,
}

impl Store {
    pub fn len(&self) -> usize {
        self.keys.len()
    }

    fn remember(&mut self, key: &str) {
        self.keys.push(key.to_string());
    }
}

impl Backend for Store {
    fn put(&mut self, key: &str, _value: &str) {
        self.remember(key);
    }
}

pub fn open(cfg: &Config) -> Store {
    let _ = &cfg.path;
    Store { keys: Vec::new() }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn remembers_keys() {
        let mut s = Store { keys: Vec::new() };
        s.put("a", "b");
        assert_eq!(s.len(), 1);
    }
}
