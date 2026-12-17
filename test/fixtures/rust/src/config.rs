pub struct Config {
    pub path: String,
}

impl Config {
    pub fn load() -> Config {
        Config { path: default_path() }
    }
}

fn default_path() -> String {
    String::from("store.db")
}
